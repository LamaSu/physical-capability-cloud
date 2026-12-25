import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { computeContractDigest } from "@pcc/spec";
import * as csdRoutes from "../routes/csd.js";
import { agentPlanRoutes, KIT_VALIDATE_CACHE_MAX_ENTRIES, KIT_VALIDATE_CACHE_TTL_MS, productionAgentPlanDeps, type AgentPlanRouteDeps } from "../routes/agent-plans.js";
import { acceptExternalPlan, snapshotSubmission, submissionDigest, type ExternalPlanSubmission, type SeamDeps } from "../services/external-plan-seam.js";
import * as planSeam from "../services/external-plan-seam.js";
import { presentPlan } from "../services/plan-presentation.js";
import { getKitRegistry, KitIntegrityError, type KitBindingEntry } from "../services/kit-registry.js";
import {
  csdSlugFromUrl,
  preloadPlanKitBindings,
  revalidatePlanSnapshots,
  type LiveCapability,
  type LiveKernel,
  type LiveKit,
  type LiveKitBinding,
  type NodeVerdict,
  type RevalidationDeps,
  type SnapshotClaim,
} from "../services/plan-snapshot-revalidation.js";

const OP = `0x${"ab".repeat(20)}` as `0x${string}`;
const OTHER_OP = `0x${"cd".repeat(20)}`;
const ZERO = `0x${"0".repeat(40)}`;
const KIT = `sha256:${"a".repeat(64)}`;
const OTHER_KIT = `sha256:${"b".repeat(64)}`;
const TYPE = "synthetic-kit-print";
const CSD = "synthetic-print";
const URL = "pcc://capabilities/synthetic-print/v2";
const NOW = 1_900_000_000;
const PRINCIPAL = "agent:synthetic-kit-buyer";
const ownerHash = (owner: string = OP) => createHash("sha256").update(owner.toLowerCase()).digest("hex");

function capability(over: Partial<LiveCapability> = {}): LiveCapability {
  return { id: "cap-kit", type: TYPE, kernelId: "kernel-kit", pricing: { currency: "USDC", baseCost: "6.50", minimum: "6.50" }, assuranceTiers: [0], tenantId: null, validUntil: null, ...over };
}
function kernel(over: Partial<LiveKernel> = {}): LiveKernel {
  return { id: "kernel-kit", operatorAddress: OP, status: "online", ...over };
}
function binding(over: Partial<LiveKitBinding> = {}): LiveKitBinding {
  return { capabilityId: "cap-kit", kernelId: "kernel-kit", csdUrl: URL, kitDigest: KIT, boundBy: ownerHash(), ...over };
}
function kit(over: Partial<LiveKit> = {}): LiveKit {
  return { kitDigest: KIT, status: "published", licensed: true, ...over };
}
function claim(over: Partial<SnapshotClaim> = {}): SnapshotClaim {
  return { nodeId: "print", capabilityId: "cap-kit", price: "6.50", currency: "USDC", tierKey: "tier0", kernelId: "kernel-kit", operator: OP, kitDigest: KIT, ...over };
}
function dependencies(over: Partial<RevalidationDeps> = {}): RevalidationDeps {
  return {
    loadCapabilities: (ids) => [capability()].filter((c) => ids.includes(c.id)),
    loadKernels: (ids) => [kernel()].filter((k) => ids.includes(k.id)),
    csdForType: (type) => type === TYPE ? CSD : null,
    loadKits: () => [kit()],
    loadKitBindings: () => [binding()],
    csdUrlForType: (type) => type === TYPE ? URL : null,
    ...over,
  };
}
function only(deps = dependencies(), node = claim()): NodeVerdict {
  const result = revalidatePlanSnapshots([node], deps, { now: NOW * 1000 });
  expect(result.verdicts).toHaveLength(1);
  return result.verdicts[0]!;
}
function unavailable(reason: string) { return { nodeId: "print", status: "unavailable", reason }; }
function submission(): ExternalPlanSubmission { return { requestId: "req-kit", reservationId: "resv-kit", nodes: [claim()], edges: [] }; }
function seam(revalidation = dependencies()): SeamDeps {
  return {
    revalidation,
    resolveProgram: () => null,
    assertProgramForTier: () => ({ ok: true }),
    evidenceFor: () => [{ requirementId: "synthetic-declaration", evidenceTypeId: "decl.self_attested", tier: 0 }],
    loadReservation: () => ({ reservationId: "resv-kit", principal: PRINCIPAL, requestId: "req-kit", currency: "USDC", maxAmountBaseUnits: 10_000_000n, expiresAt: NOW + 3600, state: "issued", payer: `0x${"11".repeat(20)}` }),
    policy: { feeBps: 0, feeRecipient: OP, reclaimAfterSec: 3600 },
    now: () => NOW,
  };
}
async function appWith(deps: AgentPlanRouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => { (req as unknown as { operatorId: string }).operatorId = PRINCIPAL; });
  await app.register(agentPlanRoutes, { deps: () => deps });
  await app.ready();
  return app;
}
function registryEntry(over: Partial<LiveKitBinding> = {}): KitBindingEntry {
  const row = binding(over);
  return {
    binding: {
      schema: "pcc.kit-binding.v0", bindingId: `kb_${"e".repeat(32)}`, kitDigest: row.kitDigest, csdUrl: row.csdUrl,
      target: { kind: "kernel", kernelId: row.kernelId, capabilityId: row.capabilityId },
      identityStatus: "proven", boundBy: row.boundBy, boundAt: "2030-01-01T00:00:00.000Z",
    }, withdrawal: null,
  };
}
function published(economics: Record<string, string> = { spdxLicense: "Apache-2.0" }) {
  return { kitDigest: KIT, publishedAt: "2030-01-01T00:00:00.000Z", manifest: { artifacts: [], economics } as never };
}

describe("plan snapshot kit binding", () => {
  it("refuses a published, licensed kit with an exact current version because sealing is unavailable", () => {
    expect(only()).toEqual(unavailable("kit-seal-unavailable"));
  });

  it.each([
    ["kit-unreadable", { loadKits: () => [kit({ status: "unreadable" })] }],
    ["kit-not-published", { loadKits: () => [kit({ status: "not-published" })] }],
    ["kit-license-missing", { loadKits: () => [kit({ licensed: false })] }],
    ["kit-license-withdrawn", { loadKits: () => [kit({ retired: true })] }],
    ["kit-owner-unknown", { loadKernels: () => [kernel({ operatorAddress: ZERO })] }],
    ["kit-bindings-unreadable", { loadKitBindings: () => null as never }],
  ] as const)("reports %s distinctly", (reason, over) => {
    expect(only(dependencies(over))).toEqual(unavailable(reason));
  });

  it.each([
    ["the owner changed", { loadKitBindings: () => [binding({ boundBy: ownerHash(OTHER_OP) })] }],
    ["the binding was withdrawn", { loadKitBindings: () => [binding({ withdrawn: true })] }],
    ["the step is not bound", { loadKitBindings: () => [] }],
    ["the binding names another version", { loadKitBindings: () => [binding({ csdUrl: "pcc://capabilities/synthetic-print/v1" })] }],
  ] as const)("names the step with the one public reason kit-binding-not-current when %s", (_name, over) => {
    const verdicts = revalidatePlanSnapshots([claim(), claim({ nodeId: "plain", kitDigest: null })], dependencies(over), { now: NOW * 1000 }).verdicts;
    expect(verdicts).toEqual([expect.objectContaining({ nodeId: "plain", status: "current" }), unavailable("kit-binding-not-current")]);
  });

  it("orders a retired kit's withdrawn license before ownership and bindings", () => {
    expect(only(dependencies({ loadKits: () => [kit({ retired: true })], loadKernels: () => [kernel({ operatorAddress: ZERO })], loadKitBindings: () => [] }))).toEqual(unavailable("kit-license-withdrawn"));
  });

  it("refuses every kit node above the 32 distinct digest limit before reading bindings", () => {
    const loadKitBindings = vi.fn(() => [binding()]);
    const loadKits = vi.fn(() => [kit()]);
    const nodes = Array.from({ length: 33 }, (_, i) => claim({ nodeId: `node-${i}`, kitDigest: `sha256:${i.toString(16).padStart(64, "0")}` }));
    const result = revalidatePlanSnapshots(nodes, dependencies({ loadKitBindings, loadKits }));
    expect(result.verdicts).toHaveLength(33);
    expect(result.verdicts.every((v) => v.status === "unavailable" && v.reason === "kit-limit-exceeded")).toBe(true);
    expect(loadKitBindings).not.toHaveBeenCalled();
    expect(loadKits).not.toHaveBeenCalled();
  });

  it.each([
    ["another kit", { kitDigest: OTHER_KIT }],
    ["another capability", { capabilityId: "cap-other" }],
    ["another kernel", { kernelId: "kernel-other" }],
  ])("reports kit-binding-not-current for a binding naming %s", (_name, over) => {
    expect(only(dependencies({ loadKitBindings: () => [binding(over)] }))).toEqual(unavailable("kit-binding-not-current"));
  });

  it("reports kit-bindings-unreadable, not an owner reason, when a binding has no boundBy", () => {
    const row = binding();
    delete (row as Partial<LiveKitBinding>).boundBy;
    expect(only(dependencies({ loadKitBindings: () => [row] }))).toEqual(unavailable("kit-bindings-unreadable"));
  });

  it("reports kit-bindings-unreadable when the binding owner is not 64 hex characters", () => {
    expect(only(dependencies({ loadKitBindings: () => [binding({ boundBy: "invalid" })] }))).toEqual(unavailable("kit-bindings-unreadable"));
  });

  it("reports kit-bindings-unreadable when more than 4,096 bindings match the claimed capability", () => {
    const rows = Array.from({ length: 4097 }, (_, i) => binding({ kernelId: `kernel-${i}` }));
    expect(only(dependencies({ loadKitBindings: () => [...rows, binding()] }))).toEqual(unavailable("kit-bindings-unreadable"));
  });

  it("collapses a withdrawn binding for another version into kit-binding-not-current", () => {
    expect(only(dependencies({ loadKitBindings: () => [binding({ withdrawn: true, csdUrl: "pcc://capabilities/synthetic-print/v1" })] }))).toEqual(unavailable("kit-binding-not-current"));
  });

  it("ignores withdrawn owner bindings when an active exact-version binding exists", () => {
    expect(only(dependencies({ loadKitBindings: () => [binding({ withdrawn: true }), binding()] }))).toEqual(unavailable("kit-seal-unavailable"));
  });

  it("reports kit-binding-not-current for an active owner binding with the same slug and another version", () => {
    expect(only(dependencies({ loadKitBindings: () => [binding({ csdUrl: "pcc://capabilities/synthetic-print/v12" })] }))).toEqual(unavailable("kit-binding-not-current"));
  });

  it.each([
    ["unreadable before unpublished", [kit({ status: "unreadable" })], "kit-unreadable"],
    ["unpublished before ownership", [kit({ status: "not-published" })], "kit-not-published"],
    ["license before ownership", [kit({ licensed: false })], "kit-license-missing"],
  ] as const)("orders %s", (_name, kits, reason) => {
    expect(only(dependencies({ loadKits: () => [...kits], loadKernels: () => [kernel({ operatorAddress: ZERO })], loadKitBindings: () => [] }))).toEqual(unavailable(reason));
  });

  it.each([
    ["missing capability", { loadCapabilities: () => [] }, { status: "missing", reason: "capability-not-found" }],
    ["missing kernel", { loadKernels: () => [] }, { status: "missing", reason: "kernel-not-found" }],
    ["offline kernel", { loadKernels: () => [kernel({ status: "offline" })] }, { status: "unavailable", reason: "kernel-not-online" }],
    ["malformed tiers", { loadCapabilities: () => [capability({ assuranceTiers: [] })] }, { status: "unavailable", reason: "malformed-tiers" }],
  ] as const)("keeps the existing %s verdict ahead of kit reasons", (_name, over, expected) => {
    expect(only(dependencies({ ...over, loadKits: () => [kit({ status: "unreadable" })] }))).toMatchObject(expected);
  });

  it("preserves the stale tier verdict before kit reasons for an unsupported tier", () => {
    expect(only(dependencies({ loadKits: () => [kit({ status: "unreadable" })] }), claim({ tierKey: "tier1" }))).toMatchObject({
      status: "stale", diffs: [{ field: "tier", claimed: "tier1", live: "tier0" }],
    });
  });

  it("refuses every eligible kit node above the digest limit before expiry checks", () => {
    const nodes = Array.from({ length: 33 }, (_, i) => claim({ nodeId: `node-${i}`, kitDigest: `sha256:${i.toString(16).padStart(64, "0")}` }));
    const result = revalidatePlanSnapshots(nodes, dependencies({ loadCapabilities: () => [capability({ validUntil: "" })] }));
    expect(result.verdicts).toHaveLength(33);
    expect(result.verdicts.every((v) => v.status === "unavailable" && v.reason === "kit-limit-exceeded")).toBe(true);
  });

  it.each([
    ["missing", null],
    ["malformed", { currency: "USDC", baseCost: "bad" }],
    ["unsettleable", { currency: "OTHER", baseCost: "6.50" }],
    ["variable", { currency: "USDC", baseCost: "6.50", perMinute: "1" }],
  ] as const)("compares %s pricing before the binding check, so an unbound kit is unpriceable", (_name, pricing) => {
    const reasons = { missing: "no-pricing", malformed: "malformed-price", unsettleable: "currency-not-settleable", variable: "variable-pricing" } as const;
    expect(only(dependencies({ loadCapabilities: () => [capability({ pricing })], loadKitBindings: () => [] }))).toEqual({ nodeId: "print", status: "unpriceable", reason: reasons[_name] });
  });

  it("treats validUntil=null as no expiry for a named kit", () => {
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil: null })] }))).toEqual(unavailable("kit-seal-unavailable"));
  });

  // A kit step needs the row to say whether it expires. Absent or undefined is unreadable; null is no expiry.
  it.each([
    ["has no validUntil property", () => { const row = capability(); delete (row as Partial<LiveCapability>).validUntil; return row; }],
    ["has validUntil set to undefined", () => capability({ validUntil: undefined })],
  ])("refuses a named kit whose capability row %s as capability-expiry-unreadable", (_name, row) => {
    expect(only(dependencies({ loadCapabilities: () => [row()] }))).toEqual(unavailable("capability-expiry-unreadable"));
    // A kit-less step on the same row keeps its verdict: it never reads the expiry.
    expect(only(dependencies({ loadCapabilities: () => [row()] }), claim({ kitDigest: null })).status).toBe("current");
  });

  // Every kit step's terms are compared before any binding check.
  it.each([
    ["a current binding", [binding()]],
    ["no binding", []],
  ] as const)("reports a changed price on a kit step as stale with its diff, with %s", (_name, rows) => {
    const deps = dependencies({ loadCapabilities: () => [capability({ pricing: { currency: "USDC", baseCost: "7.25", minimum: "7.25" } })], loadKitBindings: () => [...rows] });
    expect(only(deps)).toMatchObject({ nodeId: "print", status: "stale", diffs: [{ field: "price", claimed: "6.5", live: "7.25" }], live: { priceDecimal: "7.25" } });
  });

  it("refuses a kit step with an unchanged price and everything current as kit-seal-unavailable", () => {
    const loadKitBindings = vi.fn(() => [binding()]);
    expect(only(dependencies({ loadKitBindings }))).toEqual(unavailable("kit-seal-unavailable"));
    expect(loadKitBindings).toHaveBeenCalledTimes(1);
  });

  it.each([
    "2030-01-01T00:00:00", "", "Jan 1 2030", "not-a-date",
  ])("refuses an unreadable named-kit expiry %j, while the same row on a kit-free step stays current", (validUntil) => {
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }))).toEqual(unavailable("capability-expiry-unreadable"));
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }), claim({ kitDigest: null })).status).toBe("current");
  });

  // On a kit step a blank expiry is unreadable; on a kit-free step "" still counts as no expiry.
  it.each(["", " ", "   "])("refuses a blank expiry %j on a kit step, while a kit-free step keeps its verdict", (validUntil) => {
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }))).toEqual(unavailable("capability-expiry-unreadable"));
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }), claim({ kitDigest: null })).status).toBe("current");
    const repriced = capability({ validUntil, pricing: { currency: "USDC", baseCost: "7.25", minimum: "7.25" } });
    expect(only(dependencies({ loadCapabilities: () => [repriced] }), claim({ kitDigest: null }))).toMatchObject({
      status: "stale", diffs: [{ field: "price", claimed: "6.5", live: "7.25" }],
    });
    // The same row with no expiry gives the kit-free step the same verdicts.
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil: null })] }), claim({ kitDigest: null })).status).toBe("current");
  });

  it.each(["2035-01-01T00:00:00Z", "2035-01-01T00:00:00+02:00", "2035-01-01T00:00:00-02:00"])("checks a zoned future expiry %s before refusing unavailable sealing", (validUntil) => {
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }))).toEqual(unavailable("kit-seal-unavailable"));
  });

  it.each([new Date(NOW * 1000).toISOString(), "2000-01-01T00:00:00.000Z"])("refuses a named kit at or after expiry %s", (validUntil) => {
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }))).toEqual(unavailable("capability-expired"));
  });

  it("reports unreadable named-kit expiry while a kit-less node on the same row stays current", () => {
    const row = capability();
    Object.defineProperty(row, "validUntil", { get() { throw new Error("synthetic unreadable expiry"); } });
    expect(revalidatePlanSnapshots([claim(), claim({ nodeId: "plain", kitDigest: null })], dependencies({ loadCapabilities: () => [row] })).verdicts).toMatchObject([
      { nodeId: "plain", status: "current" }, unavailable("capability-expiry-unreadable"),
    ]);
  });

  it.each([undefined, null, ""])("does not read kit or expiry data when kitDigest=%j", (kitDigest) => {
    const row = capability();
    const unexpected = vi.fn(() => { throw new Error("synthetic unexpected kit read"); });
    Object.defineProperty(row, "validUntil", { get: unexpected });
    expect(only(dependencies({ loadCapabilities: () => [row], loadKits: unexpected, loadKitBindings: unexpected, csdUrlForType: unexpected, csdDigestForUrl: unexpected }), claim({ kitDigest: kitDigest as never })).status).toBe("current");
    expect(unexpected).not.toHaveBeenCalled();
  });

  // Each case is a one-element argument list, so an array value is passed as the value itself.
  it.each([[false], [0], [{}], [[]], [[KIT]], [`sha512:${"a".repeat(64)}`]])("refuses kitDigest=%j as kit-digest-malformed without reading kit or expiry data", (kitDigest: unknown) => {
    const row = capability();
    const unexpected = vi.fn(() => { throw new Error("synthetic unexpected kit read"); });
    Object.defineProperty(row, "validUntil", { get: unexpected });
    expect(only(dependencies({ loadCapabilities: () => [row], loadKits: unexpected, loadKitBindings: unexpected, csdUrlForType: unexpected, csdDigestForUrl: unexpected }), claim({ kitDigest: kitDigest as never })))
      .toEqual({ nodeId: "print", status: "invalid-claim", reason: "kit-digest-malformed" });
    expect(unexpected).not.toHaveBeenCalled();
  });

  it.each([null, "2035-01-01T00:00:00.000Z"])("keeps kit-less verdicts unchanged with validUntil=%j", (validUntil) => {
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil })] }), claim({ kitDigest: null })).status).toBe("current");
    expect(only(dependencies({ loadCapabilities: () => [capability({ validUntil, pricing: { currency: "USDC", baseCost: "7.25", minimum: "6.50" } })] }), claim({ kitDigest: null }))).toMatchObject({ status: "stale", diffs: [{ field: "price", claimed: "6.5", live: "7.25" }] });
  });

  it.each([`sha256:${"A".repeat(64)}`, `sha256:${"a".repeat(63)}`, "a".repeat(64), `0x${"a".repeat(64)}`])("refuses malformed kit digest %s", (kitDigest) => {
    expect(only(dependencies(), claim({ kitDigest }))).toEqual({ nodeId: "print", status: "invalid-claim", reason: "kit-digest-malformed" });
  });

  it("ignores unrelated binding rows before strict checks and the row cap", () => {
    const unrelated = Array.from({ length: 4097 }, (_, i) => binding({ capabilityId: `unrelated-${i}` }));
    expect(only(dependencies({ loadKitBindings: () => [...unrelated, binding({ capabilityId: "unrelated id" }), binding()] }))).toEqual(unavailable("kit-seal-unavailable"));
  });

  it("loads bindings once for only visible claimed capability ids", () => {
    const loadKitBindings = vi.fn(() => [binding({ capabilityId: "cap-a" }), binding({ capabilityId: "cap-z" })]);
    const result = revalidatePlanSnapshots([
      claim({ nodeId: "z", capabilityId: "cap-z" }), claim({ nodeId: "a", capabilityId: "cap-a" }), claim({ nodeId: "hidden", capabilityId: "cap-hidden" }),
    ], dependencies({ loadCapabilities: () => [capability({ id: "cap-z" }), capability({ id: "cap-a" }), capability({ id: "cap-hidden", tenantId: "tenant-other" })], loadKitBindings }), { tenantId: "tenant-mine" });
    expect(loadKitBindings).toHaveBeenCalledTimes(1);
    expect(loadKitBindings).toHaveBeenCalledWith(["cap-a", "cap-z"]);
    expect(result.verdicts.find((v) => v.nodeId === "hidden")).toEqual({ nodeId: "hidden", status: "missing", reason: "capability-not-found" });
  });

  it("skips asynchronous kit reads for a kit-less claim", async () => {
    const loadCapabilities = vi.fn(() => [capability()]);
    const loader = vi.fn(async () => ({ kits: [kit()], bindings: [binding()] }));
    const deps = dependencies({ loadCapabilities });
    expect(await preloadPlanKitBindings([claim({ kitDigest: null })], deps, loader)).toBe(deps);
    expect(loadCapabilities).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
  });

  it("keeps the original dependencies and skips capability reads without an asynchronous loader", async () => {
    const loadCapabilities = vi.fn(() => [capability()]);
    const deps = dependencies({ loadCapabilities });
    expect(await preloadPlanKitBindings([claim()], deps)).toBe(deps);
    expect(loadCapabilities).not.toHaveBeenCalled();
  });

  it("does not load bindings for a hidden-only kit claim", () => {
    const loadKitBindings = vi.fn(() => []);
    const result = revalidatePlanSnapshots([claim()], dependencies({ loadCapabilities: () => [capability({ tenantId: "tenant-other" })], loadKitBindings }), { tenantId: "tenant-mine" });
    expect(result.verdicts).toEqual([{ nodeId: "print", status: "missing", reason: "capability-not-found" }]);
    expect(loadKitBindings).not.toHaveBeenCalled();
  });

  it("reads each binding leaf once before refusing unavailable sealing", () => {
    const reads: Record<string, number> = {};
    const row = binding();
    for (const field of ["capabilityId", "kernelId", "csdUrl", "kitDigest", "boundBy"] as const) {
      const value = row[field];
      Object.defineProperty(row, field, { get() { reads[field] = (reads[field] ?? 0) + 1; return reads[field] === 1 ? value : "changed"; } });
    }
    const listReads: Record<string, number> = {};
    const rows = new Proxy([row], { get(target, key, receiver) {
      if (key === "length" || key === "0") listReads[String(key)] = (listReads[String(key)] ?? 0) + 1;
      return Reflect.get(target, key, receiver);
    } });
    expect(only(dependencies({ loadKitBindings: () => rows }))).toEqual(unavailable("kit-seal-unavailable"));
    expect(reads).toEqual({ capabilityId: 1, kernelId: 1, csdUrl: 1, kitDigest: 1, boundBy: 1 });
    expect(listReads).toEqual({ length: 1, "0": 1 });
  });

  it("reads each kit publication and license leaf once", () => {
    const reads: Record<string, number> = {};
    const row = kit();
    for (const field of ["kitDigest", "status", "licensed"] as const) {
      const value = row[field];
      Object.defineProperty(row, field, { get() { reads[field] = (reads[field] ?? 0) + 1; return reads[field] === 1 ? value : undefined; } });
    }
    const listReads: Record<string, number> = {};
    const rows = new Proxy([row], { get(target, key, receiver) {
      if (key === "length" || key === "0") listReads[String(key)] = (listReads[String(key)] ?? 0) + 1;
      return Reflect.get(target, key, receiver);
    } });
    expect(only(dependencies({ loadKits: () => rows }))).toEqual(unavailable("kit-seal-unavailable"));
    expect(reads).toEqual({ kitDigest: 1, status: 1, licensed: 1 });
    expect(listReads).toEqual({ length: 1, "0": 1 });
  });

  it("checks kit ownership from the same single kernel operator read", () => {
    let operatorReads = 0;
    const liveKernel = kernel();
    Object.defineProperty(liveKernel, "operatorAddress", { get() { operatorReads++; return operatorReads === 1 ? OP : OTHER_OP; } });
    expect(only(dependencies({ loadKernels: () => [liveKernel] }))).toEqual(unavailable("kit-seal-unavailable"));
    expect(operatorReads).toBe(1);
  });

  it("pins kit dependency members once and preserves the original receiver", () => {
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
    expect(revalidatePlanSnapshots([claim(), claim({ nodeId: "again" })], deps).verdicts).toEqual([
      { ...unavailable("kit-seal-unavailable"), nodeId: "again" }, unavailable("kit-seal-unavailable"),
    ]);
    expect(reads).toEqual({ loadKitBindings: 1, csdUrlForType: 1 });
    expect(urlCalls).toBe(1);
    expect(receivers.map((receiver) => receiver === deps)).toEqual([true, true]);
  });

  it("awaits registry work before reading live capabilities and kernels", async () => {
    const calls: string[] = [];
    const deps = dependencies({ loadCapabilities: () => { calls.push("capability"); return [capability()]; }, loadKernels: () => { calls.push("kernel"); return [kernel()]; } });
    const loaded = await preloadPlanKitBindings([claim()], deps, async (digests) => {
      calls.push("registry");
      expect(digests).toEqual([KIT]);
      await Promise.resolve();
      calls.push("resolved");
      return { kits: [kit()], bindings: [binding()] };
    });
    expect(calls).toEqual(["registry", "resolved"]);
    expect(only(loaded)).toEqual(unavailable("kit-seal-unavailable"));
    expect(calls).toEqual(["registry", "resolved", "capability", "kernel"]);
  });
});

describe("production kit loader", () => {
  it("deduplicates digests and reads bindings once, filtered to the published digests", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockImplementation(async (digest) => ({ ...published(), kitDigest: digest }));
    const retirement = vi.spyOn(registry, "retirement").mockResolvedValue(null);
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([registryEntry(), registryEntry({ kitDigest: OTHER_KIT }), registryEntry({ kitDigest: `sha256:${"f".repeat(64)}` })]);
    try {
      const loaded = await productionAgentPlanDeps().kitBindings!([KIT, KIT, OTHER_KIT], ["cap-kit"]);
      expect(get.mock.calls).toEqual([[KIT], [OTHER_KIT]]);
      expect(retirement.mock.calls).toEqual([[KIT], [OTHER_KIT]]);
      expect(list).toHaveBeenCalledTimes(1);
      expect(loaded).toMatchObject({ kits: [kit({ retired: false }), kit({ kitDigest: OTHER_KIT, retired: false })], bindings: [binding({ withdrawn: false }), binding({ kitDigest: OTHER_KIT, withdrawn: false })] });
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  it("reports a retired kit as published, not licensed for binding, and skips the binding read", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockResolvedValue(published());
    const retirement = vi.spyOn(registry, "retirement").mockResolvedValue({ retiredAt: "2030-01-02T00:00:00.000Z" } as never);
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([registryEntry()]);
    try {
      const deps = await preloadPlanKitBindings([claim()], dependencies(), productionAgentPlanDeps().kitBindings);
      expect(only(deps)).toEqual(unavailable("kit-license-withdrawn"));
      expect(list).not.toHaveBeenCalled();
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  it("reports kit-bindings-unreadable when the binding read fails", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockResolvedValue(published());
    const retirement = vi.spyOn(registry, "retirement").mockResolvedValue(null);
    const list = vi.spyOn(registry, "listBindings").mockRejectedValue(new Error("synthetic binding scan failure"));
    try {
      const deps = await preloadPlanKitBindings([claim()], dependencies(), productionAgentPlanDeps().kitBindings);
      expect(only(deps)).toEqual(unavailable("kit-bindings-unreadable"));
      expect(list).toHaveBeenCalledTimes(1);
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  it("reports kit-bindings-unreadable when more than 4,096 live rows match the plan's digests and capabilities", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockResolvedValue(published());
    const retirement = vi.spyOn(registry, "retirement").mockResolvedValue(null);
    const rows = Array.from({ length: 4097 }, (_, i) => registryEntry({ kernelId: `kernel-${i}` }));
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([...rows, registryEntry()]);
    try {
      const deps = await preloadPlanKitBindings([claim()], dependencies(), productionAgentPlanDeps().kitBindings);
      expect(only(deps)).toEqual(unavailable("kit-bindings-unreadable"));
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  // The row cap applies only after rows for other capabilities and withdrawn rows are dropped.
  it("does not count 4,100 withdrawn or other-capability rows toward the row cap, so 1 current row is read", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockResolvedValue(published());
    const retirement = vi.spyOn(registry, "retirement").mockResolvedValue(null);
    const withdrawn = (i: number) => {
      const entry = registryEntry({ kernelId: `kernel-${i}` });
      entry.withdrawal = { schema: "pcc.kit-binding-withdrawal.v0", bindingId: entry.binding.bindingId, withdrawnAt: "2030-01-02T00:00:00.000Z", withdrawnAs: "owner", withdrawnBy: ownerHash() };
      return entry;
    };
    const noise = Array.from({ length: 4100 }, (_, i) => i % 2 === 0 ? withdrawn(i) : registryEntry({ capabilityId: `cap-other-${i}` }));
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([...noise, registryEntry()]);
    const loader = vi.fn(productionAgentPlanDeps().kitBindings!);
    try {
      const deps = await preloadPlanKitBindings([claim(), claim({ nodeId: "again" })], dependencies(), loader);
      expect(loader).toHaveBeenCalledWith([KIT], ["cap-kit"]);
      expect(only(deps)).toEqual(unavailable("kit-seal-unavailable"));
      expect((await loader.mock.results[0]!.value).bindings).toEqual([binding({ withdrawn: false })]);
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  it("does no registry reads for more than 32 distinct digests and refuses every named kit", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get");
    const list = vi.spyOn(registry, "listBindings");
    const nodes = Array.from({ length: 33 }, (_, i) => claim({ nodeId: `node-${i}`, kitDigest: `sha256:${i.toString(16).padStart(64, "0")}` }));
    try {
      const deps = await preloadPlanKitBindings(nodes, dependencies(), productionAgentPlanDeps().kitBindings);
      const result = revalidatePlanSnapshots(nodes, deps);
      expect(result.verdicts).toHaveLength(33);
      expect(result.verdicts.every((v) => v.status === "unavailable" && v.reason === "kit-limit-exceeded")).toBe(true);
      expect(get).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled();
    } finally { get.mockRestore(); list.mockRestore(); }
  });

  it.each([
    ["kit-unreadable", "unreadable"], ["kit-not-published", "not-published"],
  ] as const)("reports %s without reading bindings", async (reason, status) => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockImplementation(async () => { if (status === "unreadable") throw new KitIntegrityError(KIT, "synthetic corrupt record"); return null; });
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([]);
    try {
      const deps = await preloadPlanKitBindings([claim()], dependencies(), productionAgentPlanDeps().kitBindings);
      expect(only(deps)).toEqual(unavailable(reason));
      expect(list).not.toHaveBeenCalled();
    } finally { get.mockRestore(); list.mockRestore(); }
  });

  it.each([
    ["registry.get throws a plain Error for one digest", "get"],
    ["registry.retirement throws for one digest", "retirement"],
  ] as const)("marks a kit unreadable when %s, logs it once, and still judges the other digest", async (_name, faulty) => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockImplementation(async (digest) => {
      if (faulty === "get" && digest === KIT) throw new Error("synthetic read fault");
      return { ...published(), kitDigest: digest };
    });
    const retirement = vi.spyOn(registry, "retirement").mockImplementation(async (digest) => {
      if (faulty === "retirement" && digest === KIT) throw new Error("synthetic read fault");
      return null;
    });
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([registryEntry({ kitDigest: OTHER_KIT })]);
    const log = { error: vi.fn() };
    try {
      const loaded = await productionAgentPlanDeps().kitBindings!([KIT, OTHER_KIT], ["cap-kit"], { bindings: "read", log });
      expect(loaded.kits).toEqual([{ kitDigest: KIT, status: "unreadable" }, expect.objectContaining({ kitDigest: OTHER_KIT, status: "published", licensed: true, retired: false })]);
      expect(loaded.bindings).toEqual([binding({ kitDigest: OTHER_KIT, withdrawn: false })]);
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error).toHaveBeenCalledWith({ kitDigest: KIT, errorName: "Error" }, "agent-plans: kit registry read failed");
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  it("drops withdrawn binding rows, so the step is not current", async () => {
    const entry = registryEntry();
    entry.withdrawal = { schema: "pcc.kit-binding-withdrawal.v0", bindingId: entry.binding.bindingId, withdrawnAt: "2030-01-02T00:00:00.000Z", withdrawnAs: "owner", withdrawnBy: ownerHash() };
    const get = vi.spyOn(getKitRegistry(), "get").mockResolvedValue(published());
    const retirement = vi.spyOn(getKitRegistry(), "retirement").mockResolvedValue(null);
    const list = vi.spyOn(getKitRegistry(), "listBindings").mockResolvedValue([entry]);
    try {
      const deps = await preloadPlanKitBindings([claim()], dependencies(), productionAgentPlanDeps().kitBindings);
      expect(only(deps)).toEqual(unavailable("kit-binding-not-current"));
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  it.each([
    ["empty rightsTermsHash without a license", { rightsTermsHash: "" }, "kit-license-missing"],
    ["unsupported EUPL license", { spdxLicense: "EUPL-1.2" }, "kit-license-missing"],
    ["allowed SPDX license", { spdxLicense: "Apache-2.0" }, "kit-binding-not-current"],
    ["recorded rights terms", { rightsTermsHash: `sha256:${"d".repeat(64)}` }, "kit-binding-not-current"],
  ])("refuses a published kit with %s using the verdict validate shows", async (_name, economics, reason) => {
    const get = vi.spyOn(getKitRegistry(), "get").mockResolvedValue(published(economics));
    const retirement = vi.spyOn(getKitRegistry(), "retirement").mockResolvedValue(null);
    const list = vi.spyOn(getKitRegistry(), "listBindings").mockResolvedValue([registryEntry()]);
    const app = await appWith({ ...productionAgentPlanDeps(), revalidation: dependencies() });
    try {
      const response = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ ok: false, verdicts: [unavailable(reason as string)] });
    } finally { await app.close(); get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });

  // The version a binding must name comes from resolveContractId: one active version, never ambiguity.
  function withCsdVersions(versions: Array<{ url: string; status: string }>) {
    const registry = {
      list: () => versions,
      get: (url: string) => versions.find((v) => v.url === url),
      findUrlByType: (type: string) => versions.find(({ url }) => url.split("/")[3] === type.toLowerCase())?.url,
    } as unknown as ReturnType<typeof csdRoutes.getCsdRegistry>;
    return vi.spyOn(csdRoutes, "getCsdRegistry").mockReturnValue(registry);
  }
  const V1 = "pcc://capabilities/synthetic-print/v1";
  const V2 = "pcc://capabilities/synthetic-print/v2";
  function onProductionVersions(csdUrl: string): NodeVerdict {
    const production = productionAgentPlanDeps().revalidation;
    return only(dependencies({
      csdForType: production.csdForType, csdUrlForType: production.csdUrlForType,
      loadCapabilities: () => [capability({ type: "synthetic-print" })], loadKitBindings: () => [binding({ csdUrl })],
    }));
  }

  it.each([
    ["v1 retired + v2 active, binding at v2, gets past the binding check", [{ url: V1, status: "retired" }, { url: V2, status: "active" }], V2, "kit-seal-unavailable"],
    ["v1 retired + v2 active refuses a binding at v1", [{ url: V1, status: "retired" }, { url: V2, status: "active" }], V1, "kit-binding-not-current"],
    ["v1 draft + v2 active resolves to v2", [{ url: V1, status: "draft" }, { url: V2, status: "active" }], V2, "kit-seal-unavailable"],
    ["v1 draft + v2 active refuses a binding at v1", [{ url: V1, status: "draft" }, { url: V2, status: "active" }], V1, "kit-binding-not-current"],
    ["two active versions refuse a binding at v1", [{ url: V1, status: "active" }, { url: V2, status: "active" }], V1, "kit-binding-not-current"],
    ["two active versions refuse a binding at v2", [{ url: V1, status: "active" }, { url: V2, status: "active" }], V2, "kit-binding-not-current"],
  ] as const)("resolves the exact kit definition version: %s", (_name, versions, csdUrl, reason) => {
    const read = withCsdVersions([...versions]);
    try {
      expect(onProductionVersions(csdUrl)).toEqual(unavailable(reason));
    } finally { read.mockRestore(); }
  });

  it("keeps the kit-free CSD lookup unchanged while the kit definition comes from resolveContractId", () => {
    const read = withCsdVersions([{ url: V1, status: "retired" }, { url: V2, status: "active" }]);
    try {
      const production = productionAgentPlanDeps().revalidation;
      // The slug for every plan still comes from findUrlByType (the first registered match).
      expect(production.csdForType("synthetic-print")).toBe("synthetic-print");
      expect(production.csdUrlForType!("synthetic-print")).toBe(V2);
      expect(only(dependencies({ csdForType: production.csdForType, csdUrlForType: production.csdUrlForType, loadCapabilities: () => [capability({ type: "synthetic-print" })] }), claim({ kitDigest: null })).status).toBe("current");
    } finally { read.mockRestore(); }
  });
});

describe("kit refusals at the external plan acceptance seam", () => {
  it("refuses an exact-version kit during revalidation before encoding or consuming the issued reservation", async () => {
    const revalidation = dependencies();
    const seamDeps = seam(revalidation);
    const consume = vi.fn(() => ({ ok: true as const }));
    const encoder = vi.fn(() => []);
    expect(acceptExternalPlan(submission(), { principal: PRINCIPAL }, seamDeps)).toMatchObject({ ok: false, refusal: { stage: "revalidation" }, verdicts: [unavailable("kit-seal-unavailable")] });
    const app = await appWith({ revalidation, accept: { seam: seamDeps, encodeDeal: encoder, consumeReservation: consume } });
    try {
      const response = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ refusal: { stage: "revalidation" }, verdicts: [unavailable("kit-seal-unavailable")] });
      expect(seamDeps.loadReservation("resv-kit")?.state).toBe("issued");
      expect(encoder).not.toHaveBeenCalled(); expect(consume).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("presents an unbound kit as unavailable without a live re-quote", () => {
    const proposed = submission();
    const outcome = acceptExternalPlan(proposed, { principal: PRINCIPAL }, seam(dependencies({ loadKitBindings: () => [] })));
    expect(presentPlan({ submission: proposed, outcome, asOf: new Date(NOW * 1000).toISOString() })).toMatchObject({ state: "refused", nodes: [{ nodeId: "print", state: "unavailable", reason: "kit-binding-not-current" }] });
  });

  it("reads the validate clock after registry work moves past the named capability expiry", async () => {
    let now = NOW * 1000;
    const revalidation = dependencies({ loadCapabilities: () => [capability({ validUntil: new Date(NOW * 1000 + 500).toISOString() })] });
    const app = await appWith({ revalidation, kitBindings: async () => { await Promise.resolve(); now += 1000; return { kits: [kit()], bindings: [binding()] }; }, accept: { missing: ["synthetic read-only route"] } });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const response = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
      expect(response.json()).toMatchObject({ ok: false, asOf: new Date(NOW * 1000 + 1000).toISOString(), verdicts: [unavailable("capability-expired")] });
    } finally { clock.mockRestore(); await app.close(); }
  });

  it("reads bindings after the accept clock, so a withdrawal made before the clock is seen", async () => {
    let withdrawn = false;
    const revalidation = dependencies();
    const seamDeps = seam(revalidation);
    const order: string[] = [];
    // The withdrawal lands after the quote, while the accept clock is being taken.
    seamDeps.now = () => { order.push("clock"); withdrawn = true; return NOW; };
    const consume = vi.fn(() => ({ ok: true as const }));
    const encoder = vi.fn(() => []);
    const app = await appWith({
      revalidation,
      kitBindings: async () => { order.push("bindings"); return { kits: [kit()], bindings: [binding({ withdrawn })] }; },
      accept: { seam: seamDeps, encodeDeal: encoder, consumeReservation: consume },
    });
    try {
      const response = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [unavailable("kit-binding-not-current")] } });
      expect(order).toEqual(["clock", "bindings"]);
      expect(seamDeps.loadReservation("resv-kit")?.state).toBe("issued");
      expect(encoder).not.toHaveBeenCalled(); expect(consume).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it("fingerprints and owns a kit claim before its caller mutates it", () => {
    const proposed = submission();
    const snapshot = snapshotSubmission(proposed)!;
    const digest = submissionDigest(snapshot);
    proposed.nodes[0]!.kitDigest = OTHER_KIT;
    expect(snapshot.nodes[0]?.kitDigest).toBe(KIT);
    expect(submissionDigest(snapshot)).toBe(digest);
    expect(submissionDigest(snapshotSubmission(proposed)!)).not.toBe(digest);
  });

  it("refuses a kit digest accessor without running the caller's getter", () => {
    const proposed = submission();
    const getter = vi.fn(() => KIT);
    Object.defineProperty(proposed.nodes[0], "kitDigest", { enumerable: true, get: getter });
    expect(snapshotSubmission(proposed)).toBeNull();
    expect(getter).not.toHaveBeenCalled();
  });

  it.each(["validate", "accept"] as const)("counts distinct digests over duplicate node ids the same way in preload and revalidation (%s)", async (route) => {
    const digest = (i: number) => `sha256:${i.toString(16).padStart(64, "0")}`;
    // 31 unique kit nodes plus two copies of one node id naming two more digests: 33 distinct digests.
    const nodes = [
      ...Array.from({ length: 31 }, (_, i) => claim({ nodeId: `node-${i}`, kitDigest: digest(i) })),
      claim({ nodeId: "dup", kitDigest: digest(31) }), claim({ nodeId: "dup", kitDigest: digest(32) }),
    ];
    const loader = vi.fn(async (digests: string[]) => ({ kits: digests.map((kitDigest) => kit({ kitDigest })), bindings: digests.map((kitDigest) => binding({ kitDigest })) }));
    const revalidation = dependencies();
    const seamDeps = seam(revalidation);
    const consume = vi.fn(() => ({ ok: true as const }));
    const app = await appWith({ revalidation, kitBindings: loader, accept: { seam: seamDeps, encodeDeal: vi.fn(() => []), consumeReservation: consume } });
    try {
      const response = route === "validate"
        ? await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes } })
        : await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: { ...submission(), nodes } });
      expect(response.statusCode).toBe(route === "validate" ? 200 : 422);
      const verdicts = response.json().verdicts as NodeVerdict[];
      expect(verdicts).toHaveLength(32);
      expect(verdicts.find((v) => v.nodeId === "dup")).toEqual({ nodeId: "dup", status: "invalid-claim", reason: "duplicate-node-id" });
      expect(verdicts.filter((v) => v.nodeId !== "dup").every((v) => v.status === "unavailable" && v.reason === "kit-limit-exceeded")).toBe(true);
      expect(loader).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(seamDeps.loadReservation("resv-kit")?.state).toBe("issued");
    } finally { await app.close(); }
  });

  it.each([false, 0, {}])("refuses kitDigest %j with kit-digest-malformed on that step, keeping the fingerprint of a node without one", (kitDigest) => {
    const plain = submission();
    delete plain.nodes[0]!.kitDigest;
    const odd = submission();
    (odd.nodes[0] as unknown as Record<string, unknown>).kitDigest = kitDigest;
    expect(submissionDigest(snapshotSubmission(odd)!)).toBe(submissionDigest(snapshotSubmission(plain)!));
    const accepting = (): SeamDeps => ({ ...seam(), policy: { feeBps: 0, feeRecipient: ZERO as `0x${string}`, reclaimAfterSec: 3600 } });
    expect(acceptExternalPlan(plain, { principal: PRINCIPAL }, accepting()).ok).toBe(true);
    const refused = { nodeId: "print", status: "invalid-claim", reason: "kit-digest-malformed" };
    expect(acceptExternalPlan(odd, { principal: PRINCIPAL }, accepting())).toMatchObject({ ok: false, refusal: { stage: "revalidation", verdicts: [refused] }, verdicts: [refused] });
    expect(revalidatePlanSnapshots(odd.nodes as SnapshotClaim[], dependencies(), { now: NOW * 1000 })).toEqual({ ok: false, verdicts: [refused] });
  });

  it.each([null, ""])("keeps kitDigest %j kit-free: same snapshot, fingerprint and verdicts as a node without one", (kitDigest) => {
    const plain = submission();
    delete plain.nodes[0]!.kitDigest;
    const odd = submission();
    (odd.nodes[0] as unknown as Record<string, unknown>).kitDigest = kitDigest;
    expect(snapshotSubmission(odd)).toStrictEqual(snapshotSubmission(plain));
    expect(submissionDigest(snapshotSubmission(odd)!)).toBe(submissionDigest(snapshotSubmission(plain)!));
    const accepting = (): SeamDeps => ({ ...seam(), policy: { feeBps: 0, feeRecipient: ZERO as `0x${string}`, reclaimAfterSec: 3600 } });
    const expected = acceptExternalPlan(plain, { principal: PRINCIPAL }, accepting());
    expect(expected.ok).toBe(true);
    expect(acceptExternalPlan(odd, { principal: PRINCIPAL }, accepting())).toEqual(expected);
  });

  it.each(["validate", "accept"] as const)("refuses a non-digest kit value on %s before the registry is asked", async (route) => {
    const loader = vi.fn(async () => ({ kits: [kit()], bindings: [binding()] }));
    const revalidation = dependencies();
    const seamDeps = seam(revalidation);
    const consume = vi.fn(() => ({ ok: true as const }));
    const app = await appWith({ revalidation, kitBindings: loader, accept: { seam: seamDeps, encodeDeal: vi.fn(() => []), consumeReservation: consume } });
    const nodes = [{ ...claim(), kitDigest: false }];
    try {
      const response = route === "validate"
        ? await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes } })
        : await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: { ...submission(), nodes } });
      expect(response.statusCode).toBe(route === "validate" ? 200 : 422);
      expect(response.json().verdicts).toEqual([{ nodeId: "print", status: "invalid-claim", reason: "kit-digest-malformed" }]);
      expect(loader).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(seamDeps.loadReservation("resv-kit")?.state).toBe("issued");
    } finally { await app.close(); }
  });
});

// Accept reads kit claims only from the seam's own no-code copy of the body, never the raw body.
describe("accept runs no caller code before the seam's own copy", () => {
  async function appWithRawBody(deps: AgentPlanRouteDeps, body: () => unknown): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => { (req as unknown as { operatorId: string }).operatorId = PRINCIPAL; });
    // The parsed JSON body is replaced by caller-shaped data that would run code if read directly.
    app.addHook("preHandler", async (req) => { (req as unknown as { body: unknown }).body = body(); });
    await app.register(agentPlanRoutes, { deps: () => deps });
    await app.ready();
    return app;
  }
  async function acceptWith(body: () => unknown, callerCode: () => number) {
    const revalidation = dependencies();
    const seamDeps = seam(revalidation);
    const loader = vi.fn(async () => ({ kits: [kit()], bindings: [binding()] }));
    const consume = vi.fn(() => ({ ok: true as const }));
    const original = planSeam.acceptExternalPlanReadingKitsLast;
    let callerCodeAtSeam = -1;
    const seamCall = vi.spyOn(planSeam, "acceptExternalPlanReadingKitsLast").mockImplementation((...args) => {
      callerCodeAtSeam = callerCode();
      return original(...args);
    });
    const app = await appWithRawBody({ revalidation, kitBindings: loader, accept: { seam: seamDeps, encodeDeal: vi.fn(() => []), consumeReservation: consume } }, body);
    try {
      const response = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
      expect(seamCall).toHaveBeenCalledTimes(1);
      expect(callerCodeAtSeam).toBe(0);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ refusal: { stage: "submission", reason: "malformed-submission" } });
      expect(loader).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(seamDeps.loadReservation("resv-kit")?.state).toBe("issued");
    } finally { seamCall.mockRestore(); await app.close(); }
  }

  it("does not run a getter on the raw body", async () => {
    const getter = vi.fn(() => [claim()]);
    await acceptWith(() => {
      const body: Record<string, unknown> = { requestId: "req-kit", reservationId: "resv-kit", edges: [] };
      Object.defineProperty(body, "nodes", { enumerable: true, get: getter });
      return body;
    }, () => getter.mock.calls.length);
    expect(getter).not.toHaveBeenCalled();
  });

  it("does not run a trap on a Proxy body", async () => {
    const traps: string[] = [];
    const handler = new Proxy({}, {
      get: (_t, name) => (...args: unknown[]) => {
        traps.push(String(name));
        return (Reflect as unknown as Record<string, (...a: unknown[]) => unknown>)[String(name)]!(...args);
      },
    });
    await acceptWith(() => new Proxy(submission(), handler), () => traps.length);
    expect(traps).toEqual([]);
  });
});

// Validate keeps registry answers for at most 5 s; accept always reads.
describe("validate's in-process registry cache", () => {
  let clock = 50_000;
  function cacheWorld(loader: AgentPlanRouteDeps["kitBindings"]) {
    const revalidation = dependencies();
    const seamDeps = seam(revalidation);
    return { seamDeps, deps: { revalidation, kitBindings: loader, accept: { seam: seamDeps, encodeDeal: vi.fn(() => []), consumeReservation: vi.fn(() => ({ ok: true as const })) } } as AgentPlanRouteDeps };
  }
  const validateKit = (app: FastifyInstance, node = claim()) => app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [node] } });
  async function withClock<T>(run: () => Promise<T>): Promise<T> {
    clock = 50_000;
    const timer = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try { return await run(); } finally { timer.mockRestore(); }
  }

  it("does no registry read for a repeat inside the window", () => withClock(async () => {
    const loader = vi.fn(async () => ({ kits: [kit()], bindings: [binding()] }));
    const app = await appWith(cacheWorld(loader).deps);
    try {
      const first = await validateKit(app);
      clock += KIT_VALIDATE_CACHE_TTL_MS;
      const repeat = await validateKit(app);
      expect(loader).toHaveBeenCalledTimes(1);
      expect(repeat.json().verdicts).toEqual(first.json().verdicts);
    } finally { await app.close(); }
  }));

  it("reads the registry again after the window", () => withClock(async () => {
    const loader = vi.fn(async () => ({ kits: [kit()], bindings: [binding()] }));
    const app = await appWith(cacheWorld(loader).deps);
    try {
      await validateKit(app);
      clock += KIT_VALIDATE_CACHE_TTL_MS + 1;
      await validateKit(app);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }
  }));

  it("never uses the cache on accept", () => withClock(async () => {
    const loader = vi.fn(async () => ({ kits: [kit()], bindings: [binding()] }));
    const { deps, seamDeps } = cacheWorld(loader);
    const app = await appWith(deps);
    try {
      await validateKit(app);
      for (let i = 0; i < 2; i++) {
        const response = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
        expect(response.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [unavailable("kit-seal-unavailable")] } });
      }
      expect(loader).toHaveBeenCalledTimes(3);
      expect(seamDeps.loadReservation("resv-kit")?.state).toBe("issued");
    } finally { await app.close(); }
  }));

  it("does not cache a failed read", () => withClock(async () => {
    let call = 0;
    const loader = vi.fn(async () => {
      call++;
      if (call === 1) throw new Error("synthetic registry outage");
      if (call === 2) return { kits: [kit()], bindings: null };
      if (call === 3) return { kits: [kit({ status: "unreadable" })], bindings: [binding()] };
      return { kits: [kit()], bindings: [binding()] };
    });
    const app = await appWith(cacheWorld(loader).deps);
    try {
      expect((await validateKit(app)).statusCode).toBe(500);
      for (let i = 0; i < 4; i++) await validateKit(app);
      // Reads 2 and 3 failed and were not kept; read 4 was kept and served read 5.
      expect(loader).toHaveBeenCalledTimes(4);
    } finally { await app.close(); }
  }));

  it("keys entries by digests and capability ids, and keeps at most 256, evicting the oldest first", () => withClock(async () => {
    const loader = vi.fn(async (digests: string[]) => ({ kits: digests.map((kitDigest) => kit({ kitDigest })), bindings: [] }));
    const app = await appWith(cacheWorld(loader).deps);
    const digest = (i: number) => `sha256:${i.toString(16).padStart(64, "0")}`;
    try {
      await validateKit(app, claim({ capabilityId: "cap-other" }));
      await validateKit(app);
      const validateRead = expect.objectContaining({ bindings: "skip" });
      expect(loader.mock.calls).toEqual([[[KIT], ["cap-other"], validateRead], [[KIT], ["cap-kit"], validateRead]]);
      for (let i = 0; i < KIT_VALIDATE_CACHE_MAX_ENTRIES - 1; i++) await validateKit(app, claim({ kitDigest: digest(i) }));
      expect(loader).toHaveBeenCalledTimes(KIT_VALIDATE_CACHE_MAX_ENTRIES + 1);
      // 257 distinct keys were read: the first (cap-other) was evicted, the second is still held.
      await validateKit(app);
      expect(loader).toHaveBeenCalledTimes(KIT_VALIDATE_CACHE_MAX_ENTRIES + 1);
      await validateKit(app, claim({ capabilityId: "cap-other" }));
      expect(loader).toHaveBeenCalledTimes(KIT_VALIDATE_CACHE_MAX_ENTRIES + 2);
    } finally { await app.close(); }
  }));
});

// Validate does not reveal binding state; accept keeps the detailed reasons.
describe("validate shows every binding state as kit-binding-not-current", () => {
  it("answers identical validate bodies for plans that differ only in binding state", async () => {
    const states: Array<[string, LiveKitBinding[] | null, string]> = [
      ["current, but not sealable", [binding()], "kit-seal-unavailable"],
      ["unbound", [], "kit-binding-not-current"],
      ["withdrawn", [binding({ withdrawn: true })], "kit-binding-not-current"],
      ["owned by someone else", [binding({ boundBy: ownerHash(OTHER_OP) })], "kit-binding-not-current"],
      ["for another version", [binding({ csdUrl: "pcc://capabilities/synthetic-print/v1" })], "kit-binding-not-current"],
      ["unreadable", null, "kit-bindings-unreadable"],
    ];
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const bodies: string[] = [];
    try {
      for (const [, rows, acceptReason] of states) {
        const revalidation = dependencies();
        const seamDeps = seam(revalidation);
        const app = await appWith({ revalidation, kitBindings: async () => ({ kits: [kit()], bindings: rows }), accept: { seam: seamDeps, encodeDeal: vi.fn(() => []), consumeReservation: vi.fn(() => ({ ok: true as const })) } });
        try {
          const validation = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
          expect(validation.statusCode).toBe(200);
          bodies.push(validation.body);
          const accepted = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
          expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [unavailable(acceptReason)] } });
        } finally { await app.close(); }
      }
    } finally { clock.mockRestore(); }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ ok: false, verdicts: [unavailable("kit-binding-not-current")], asOf: new Date(NOW * 1000).toISOString() });
  });

  it("shows an unknown owner as kit-binding-not-current on validate and kit-owner-unknown on accept", async () => {
    const revalidation = dependencies({ loadKernels: () => [kernel({ operatorAddress: ZERO })] });
    const seamDeps = seam(revalidation);
    const app = await appWith({ revalidation, accept: { seam: seamDeps, encodeDeal: vi.fn(() => []), consumeReservation: vi.fn(() => ({ ok: true as const })) } });
    try {
      const validation = await app.inject({ method: "POST", url: "/api/agent-plans/validate", payload: { nodes: [claim()] } });
      expect(validation.json().verdicts).toEqual([unavailable("kit-binding-not-current")]);
      const accepted = await app.inject({ method: "POST", url: "/api/settlement/agent-plans/accept", payload: submission() });
      expect(accepted.json()).toMatchObject({ refusal: { stage: "revalidation", verdicts: [unavailable("kit-owner-unknown")] } });
    } finally { await app.close(); }
  });
});

describe("one resolved definition URL for a kit step", () => {
  const OTHER_URL = "pcc://capabilities/other-print/v1";
  const mismatched = (over: Partial<RevalidationDeps> = {}) => dependencies({
    csdForType: () => "kit-print", csdUrlForType: vi.fn(() => OTHER_URL), loadKitBindings: () => [binding({ csdUrl: OTHER_URL })], ...over,
  });

  it("refuses a kit step whose resolved URL names another definition than its slug, even with a binding on that URL", () => {
    expect(only(mismatched())).toEqual(unavailable("kit-binding-not-current"));
  });

  it("keeps the same setup current on a kit-free step, without asking for the resolved URL", () => {
    const deps = mismatched();
    expect(only(deps, claim({ kitDigest: null })).status).toBe("current");
    expect(deps.csdUrlForType).not.toHaveBeenCalled();
  });

  it.each([
    ["names another definition", (): string | null => OTHER_URL],
    ["cannot be resolved", (): string | null => null],
  ] as const)("refuses before comparing terms when the resolved URL %s", (_name, url) => {
    const changedPrice = { loadCapabilities: () => [capability({ pricing: { currency: "USDC", baseCost: "7.25", minimum: "7.25" } })] };
    expect(only(mismatched({ ...changedPrice, csdUrlForType: url }))).toEqual(unavailable("kit-binding-not-current"));
  });
});

describe("a kit's pinned definition content", () => {
  const CONTENT = `sha256:${"c".repeat(64)}`;
  const CHANGED = `sha256:${"d".repeat(64)}`;
  const pinned = (digest = CONTENT, csdUrl = URL) => kit({ definitions: [{ csdUrl, capabilityContractDigest: digest }] });

  it("keeps the verdict when the content at the resolved URL is unchanged", () => {
    expect(only(dependencies({ loadKits: () => [pinned()], csdDigestForUrl: (u) => u === URL ? CONTENT : null }))).toEqual(unavailable("kit-seal-unavailable"));
  });

  it("refuses kit-definition-changed when the content at the same URL changed", () => {
    expect(only(dependencies({ loadKits: () => [pinned()], csdDigestForUrl: () => CHANGED }))).toEqual(unavailable("kit-definition-changed"));
  });

  it.each([
    ["answers null", { csdDigestForUrl: (): string | null => null }],
    ["throws", { csdDigestForUrl: (): string | null => { throw new Error("synthetic definition read fault"); } }],
    ["is not wired", {}],
  ] as const)("refuses kit-unreadable when the definition reader %s", (_name, over) => {
    expect(only(dependencies({ loadKits: () => [pinned()], ...over }))).toEqual(unavailable("kit-unreadable"));
  });

  it("compares only a pin for the resolved URL", () => {
    const reader = vi.fn(() => CHANGED);
    expect(only(dependencies({ loadKits: () => [pinned(CONTENT, "pcc://capabilities/synthetic-print/v1")], csdDigestForUrl: reader }))).toEqual(unavailable("kit-seal-unavailable"));
    expect(reader).not.toHaveBeenCalled();
  });

  it("compares terms first, and reads the content once per URL for two steps", () => {
    const reader = vi.fn(() => CHANGED);
    const changedPrice = { loadCapabilities: () => [capability({ pricing: { currency: "USDC", baseCost: "7.25", minimum: "7.25" } })] };
    expect(only(dependencies({ ...changedPrice, loadKits: () => [pinned()], csdDigestForUrl: reader }))).toMatchObject({ status: "stale", diffs: [{ field: "price" }] });
    expect(reader).not.toHaveBeenCalled();
    const verdicts = revalidatePlanSnapshots([claim(), claim({ nodeId: "again" })], dependencies({ loadKits: () => [pinned()], csdDigestForUrl: reader }), { now: NOW * 1000 }).verdicts;
    expect(verdicts).toEqual([{ ...unavailable("kit-definition-changed"), nodeId: "again" }, unavailable("kit-definition-changed")]);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("refuses kit-definition-changed at the acceptance seam", () => {
    const outcome = acceptExternalPlan(submission(), { principal: PRINCIPAL }, seam(dependencies({ loadKits: () => [pinned()], csdDigestForUrl: () => CHANGED })));
    expect(outcome).toMatchObject({ ok: false, refusal: { stage: "revalidation", verdicts: [unavailable("kit-definition-changed")] } });
  });

  it("reads the current definition content as the manifest pins it, and answers null when it cannot be read", async () => {
    const definition = { url: URL, kind: "capability", status: "active", name: "Synthetic print" };
    const read = vi.spyOn(csdRoutes, "getCsdRegistry").mockReturnValue({
      resolve: (u: string) => { if (u === URL) return definition; throw new Error("synthetic unknown definition"); },
    } as unknown as ReturnType<typeof csdRoutes.getCsdRegistry>);
    try {
      const production = productionAgentPlanDeps().revalidation;
      expect(production.csdDigestForUrl!(URL)).toBe(await computeContractDigest(definition as never));
      expect(production.csdDigestForUrl!("pcc://capabilities/synthetic-missing/v1")).toBeNull();
    } finally { read.mockRestore(); }
  });

  it("reports the definitions a published manifest pins from the production loader", async () => {
    const registry = getKitRegistry();
    const get = vi.spyOn(registry, "get").mockResolvedValue({ ...published(), manifest: { artifacts: [], economics: { spdxLicense: "Apache-2.0" }, capabilities: [{ csdUrl: URL, capabilityContractDigest: CONTENT }] } as never });
    const retirement = vi.spyOn(registry, "retirement").mockResolvedValue(null);
    const list = vi.spyOn(registry, "listBindings").mockResolvedValue([registryEntry()]);
    try {
      const loaded = await productionAgentPlanDeps().kitBindings!([KIT], ["cap-kit"], { bindings: "skip" });
      expect(loaded).toEqual({ kits: [{ ...kit({ retired: false }), definitions: [{ csdUrl: URL, capabilityContractDigest: CONTENT }] }], bindings: "not-read" });
      expect(list).not.toHaveBeenCalled();
      const deps = await preloadPlanKitBindings([claim()], dependencies({ csdDigestForUrl: () => CHANGED }), productionAgentPlanDeps().kitBindings, { bindings: "read" });
      expect(only(deps)).toEqual(unavailable("kit-definition-changed"));
    } finally { get.mockRestore(); retirement.mockRestore(); list.mockRestore(); }
  });
});
