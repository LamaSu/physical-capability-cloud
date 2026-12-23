/** Synthetic live rows and reservation stand-ins mirror external-plan-trace.test.ts. */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { EvidenceRequirement } from "@pcc/spec";
import {
  acceptExternalPlan,
  snapshotSubmission,
  submissionDigest,
  type ExternalPlanSubmission,
  type ReservationRecord,
  type SeamDeps,
  type SeamResult,
} from "../services/external-plan-seam.js";
import {
  revalidatePlanSnapshots,
  type LiveCapability,
  type LiveKernel,
  type LiveKitBinding,
  type RevalidationDeps,
} from "../services/plan-snapshot-revalidation.js";
import { presentPlan } from "../services/plan-presentation.js";

const A = (b: string) => `0x${b.repeat(20)}` as `0x${string}`;
const OP_PRINT = A("aa");
const OP_MAIL = A("bb");
const PROGRAM = `0x${"d2".repeat(32)}`;
const KIT = `sha256:${"a1".repeat(32)}`;
const OTHER_KIT = `sha256:${"b2".repeat(32)}`;
const THIRD_KIT = `sha256:${"c3".repeat(32)}`;
const NOW = 1_900_000_000;
const PRINT = "document-print-and-mail";
const CTX = { principal: "agent:buyer-1" };

function binding(overrides: Partial<LiveKitBinding> = {}): LiveKitBinding {
  return { kitDigest: KIT, csdUrl: `pcc://capabilities/${PRINT}/v1`, kernelId: "k-print", capabilityId: "cap-print", ...overrides };
}

/** Live data and the loaded reservation are stand-ins; all acceptance code is real. */
function world() {
  const caps: LiveCapability[] = [
    { id: "cap-print", type: PRINT, kernelId: "k-print", pricing: { currency: "USDC", baseCost: "6.50", minimum: "6.50" }, assuranceTiers: [0, 1, 2], tenantId: null },
    { id: "cap-mail", type: "mail.drop", kernelId: "k-mail", pricing: { currency: "USDC", baseCost: "3.25", minimum: "3.25" }, assuranceTiers: [0], tenantId: null },
  ];
  const kernels: LiveKernel[] = [
    { id: "k-print", operatorAddress: OP_PRINT, status: "online" },
    { id: "k-mail", operatorAddress: OP_MAIL, status: "online" },
  ];
  const bindings = [binding(), binding({ kitDigest: OTHER_KIT, csdUrl: "pcc://capabilities/courier-route/v1", kernelId: "k-mail", capabilityId: "cap-mail" })];
  const csdOfType: Record<string, string> = { [PRINT]: PRINT, "mail.drop": "courier-route" };
  const evidence: Record<string, EvidenceRequirement[]> = {
    [`${PRINT}|tier2`]: [
      { requirementId: "print.kernel-log", evidenceTypeId: "execution_completed", tier: 2 },
      { requirementId: "mail.carrier-scan", evidenceTypeId: "courier_pickup_confirmed", tier: 2 },
    ],
    "courier-route|tier0": [{ requirementId: "drop.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
  };
  const record: ReservationRecord = {
    reservationId: "resv-1", principal: CTX.principal, requestId: "req-42", currency: "USDC",
    maxAmountBaseUnits: 20_000_000n, expiresAt: NOW + 3600, state: "issued", payer: A("11"),
  };
  const loadKitBindings = vi.fn((ids: string[]) => bindings.filter((b) => ids.includes(b.capabilityId)));
  const loadReservation = vi.fn((id: string) => id === record.reservationId ? record : null);
  const deps: SeamDeps = {
    revalidation: {
      loadCapabilities: (ids) => caps.filter((c) => ids.includes(c.id)),
      loadKernels: (ids) => kernels.filter((k) => ids.includes(k.id)),
      loadKitBindings,
      csdForType: (t) => csdOfType[t] ?? null,
    },
    resolveProgram: (csd, tierKey) => csd === PRINT && tierKey === "tier2" ? PROGRAM : null,
    assertProgramForTier: ({ csd, tierKey, committedProgramHash }) =>
      csd === PRINT && tierKey === "tier2" && committedProgramHash?.toLowerCase() === PROGRAM
        ? { ok: true }
        : { ok: false, code: "program-hash-mismatch" },
    evidenceFor: (csd, tierKey) => evidence[`${csd}|${tierKey}`] ?? null,
    loadReservation,
    policy: { feeBps: 235, feeRecipient: A("fe"), reclaimAfterSec: 7 * 24 * 3600 },
    now: () => NOW,
  };
  return { deps, caps, kernels, bindings, record, loadReservation, loadKitBindings };
}

/** Mail is submitted first although its predecessor, print, must execute first. */
function agentDag(withKit = true): ExternalPlanSubmission {
  return {
    requestId: "req-42", reservationId: "resv-1",
    nodes: [
      { nodeId: "mail", capabilityId: "cap-mail", price: "3.25", currency: "USDC", tierKey: "tier0", kernelId: "k-mail", operator: OP_MAIL },
      { nodeId: "print", capabilityId: "cap-print", price: "6.50", currency: "USDC", tierKey: "tier2", kernelId: "k-print", operator: OP_PRINT, committedProgramHash: PROGRAM, ...(withKit ? { kitDigest: KIT } : {}) },
    ],
    edges: [{ from: "print", to: "mail" }],
  };
}

function revalidationRefusal(result: SeamResult) {
  expect(result.ok).toBe(false);
  if (result.ok || result.refusal.stage !== "revalidation") throw new Error("Expected a revalidation refusal");
  expect(result.refusal.stage).toBe("revalidation");
  return result.refusal;
}

function fingerprint(submission: ExternalPlanSubmission): string {
  const snapshot = snapshotSubmission(submission);
  if (snapshot === null) throw new Error("Synthetic submission must produce a snapshot");
  return submissionDigest(snapshot);
}

let testCount = 0;
let assertionCount = 0;
afterEach(() => {
  testCount += 1;
  assertionCount += expect.getState().assertionCalls;
});
afterAll(() => {
  console.info(`plan-snapshot-kit-binding: ${testCount} tests, ${assertionCount} assertions`);
});

describe("quoted capability kit binding", () => {
  it("is current and accepted for an active matching binding, without changing the accepted deal", () => {
    const { deps } = world();
    const dag = agentDag();
    expect(revalidatePlanSnapshots(dag.nodes, deps.revalidation).verdicts.map((v) => v.status)).toEqual(["current", "current"]);
    expect(snapshotSubmission(dag)?.nodes[1]?.kitDigest).toBe(KIT);
    const accepted = acceptExternalPlan(dag, CTX, deps);
    const kitless = acceptExternalPlan(agentDag(false), CTX, world().deps);
    expect(accepted.ok && kitless.ok).toBe(true);
    if (!accepted.ok || !kitless.ok) return;
    expect(accepted.plan.acceptedDealDigest).toBe(kitless.plan.acceptedDealDigest);
    expect(accepted.plan).toEqual(kitless.plan);
  });

  it("compares a live kit digest case-insensitively and resolves the CSD slug from its URL", () => {
    const { deps, bindings } = world();
    bindings[0] = binding({ kitDigest: KIT.toUpperCase(), csdUrl: `PCC://capabilities/${PRINT}/v7` });
    expect(revalidatePlanSnapshots([agentDag().nodes[1]!], deps.revalidation)).toMatchObject({ ok: true, verdicts: [{ nodeId: "print", status: "current" }] });
  });

  it.each([
    ["withdrawn (absent)", [] as LiveKitBinding[], ""],
    ["replaced by another kit", [binding({ kitDigest: OTHER_KIT })], OTHER_KIT],
    ["bound to another CSD", [binding({ csdUrl: "pcc://capabilities/another-csd/v1" })], ""],
    ["bound on another kernel", [binding({ kernelId: "k-another" })], ""],
    ["bound to another capability", [binding({ capabilityId: "cap-another" })], ""],
  ])("is stale when the quoted kit is %s, and the seam refuses at revalidation", (_name, rows, live) => {
    const { deps, bindings, record } = world();
    bindings.splice(0, bindings.length, ...rows);
    const expected = { nodeId: "print", status: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live }] };
    expect(revalidatePlanSnapshots([agentDag().nodes[1]!], deps.revalidation)).toMatchObject({ ok: false, verdicts: [expected] });
    expect(revalidationRefusal(acceptExternalPlan(agentDag(), CTX, deps)).verdicts).toMatchObject([expected]);
    expect(record.state).toBe("issued");
  });

  it("re-quotes only distinct digests for the live capability, kernel and CSD, in sorted order", () => {
    const { deps, bindings } = world();
    bindings.splice(0, bindings.length,
      binding({ kitDigest: THIRD_KIT }), binding({ kitDigest: OTHER_KIT }), binding({ kitDigest: THIRD_KIT }),
      binding({ kitDigest: KIT, kernelId: "k-other" }), binding({ kitDigest: KIT, csdUrl: "pcc://capabilities/other-csd/v1" }),
    );
    expect(revalidatePlanSnapshots([agentDag().nodes[1]!], deps.revalidation).verdicts).toMatchObject([
      { nodeId: "print", status: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live: `${OTHER_KIT},${THIRD_KIT}` }] },
    ]);
  });

  it("is unavailable with kit-unverifiable when the loader is absent", () => {
    const { deps, record } = world();
    delete deps.revalidation.loadKitBindings;
    const expected = { nodeId: "print", status: "unavailable", reason: "kit-unverifiable" };
    expect(revalidatePlanSnapshots([agentDag().nodes[1]!], deps.revalidation)).toEqual({ ok: false, verdicts: [expected] });
    expect(revalidationRefusal(acceptExternalPlan(agentDag(), CTX, deps)).verdicts).toEqual([expected]);
    expect(record.state).toBe("issued");
  });

  it.each([
    ["unrecognized format", "bad-kit"],
    ["short digest", `sha256:${"a".repeat(63)}`],
    ["uppercase claim", KIT.toUpperCase()],
    ["null", null],
    ["non-string", 12],
  ])("rejects a malformed kitDigest (%s) before loading kit bindings", (_name, value) => {
    const { deps, loadKitBindings } = world();
    const dag = agentDag();
    dag.nodes[1]!.kitDigest = value as string;
    const expected = { nodeId: "print", status: "invalid-claim", reason: "malformed-cross-check" };
    expect(revalidatePlanSnapshots([dag.nodes[1]!], deps.revalidation)).toEqual({ ok: false, verdicts: [expected] });
    expect(revalidationRefusal(acceptExternalPlan(dag, CTX, deps)).verdicts).toEqual([expected]);
    expect(loadKitBindings).not.toHaveBeenCalled();
  });

  it("never calls the loader when no node claims a kit", () => {
    const { deps, loadKitBindings } = world();
    deps.revalidation.loadKitBindings = loadKitBindings.mockImplementation(() => { throw new Error("must not load kits"); });
    expect(revalidatePlanSnapshots(agentDag(false).nodes, deps.revalidation).ok).toBe(true);
    expect(acceptExternalPlan(agentDag(false), CTX, deps).ok).toBe(true);
    expect(loadKitBindings).not.toHaveBeenCalled();
  });
});

describe("one owned live kit-binding read", () => {
  it("loads once with sorted distinct ids only from valid kit claims whose capabilities are visible", () => {
    const { deps, caps, loadKitBindings } = world();
    caps.push({ ...caps[0]!, id: "cap-private", tenantId: "another-tenant" });
    const dag = agentDag();
    dag.nodes[0]!.kitDigest = OTHER_KIT;
    dag.nodes.push(
      { ...dag.nodes[1]!, nodeId: "print-again" },
      { ...dag.nodes[1]!, nodeId: "private", capabilityId: "cap-private" },
      { ...dag.nodes[1]!, nodeId: "invalid", capabilityId: "cap-invalid", kitDigest: "bad" },
    );
    const result = revalidatePlanSnapshots(dag.nodes, deps.revalidation);
    expect(loadKitBindings).toHaveBeenCalledTimes(1);
    expect(loadKitBindings).toHaveBeenCalledWith(["cap-mail", "cap-print"]);
    expect(result.verdicts.map((v) => [v.nodeId, v.status])).toEqual([
      ["invalid", "invalid-claim"], ["mail", "current"], ["print", "current"], ["print-again", "current"], ["private", "missing"],
    ]);
  });

  it("does not load bindings for only invisible capability claims", () => {
    const { deps, caps, loadKitBindings } = world();
    caps[0]!.tenantId = "another-tenant";
    expect(revalidatePlanSnapshots([agentDag().nodes[1]!], deps.revalidation).verdicts).toEqual([
      { nodeId: "print", status: "missing", reason: "capability-not-found" },
    ]);
    expect(loadKitBindings).not.toHaveBeenCalled();
  });

  it.each(["direct", "seam"])("captures the %s loader once with its original receiver and reads every binding field once", (entry) => {
    const { deps } = world();
    const rv = deps.revalidation;
    let loaderReads = 0;
    const fieldReads = new Map<string, number>();
    const source = binding();
    const row = Object.fromEntries(Object.keys(source).map((key) => [key, undefined]));
    for (const key of Object.keys(source) as Array<keyof LiveKitBinding>) {
      Object.defineProperty(row, key, { get() {
        const n = (fieldReads.get(key) ?? 0) + 1;
        fieldReads.set(key, n);
        return n === 1 ? source[key] : "changed-on-second-read";
      } });
    }
    const load = vi.fn(function (this: RevalidationDeps, ids: string[]) {
      expect(this).toBe(rv);
      expect(ids).toEqual(["cap-print"]);
      return [row as unknown as LiveKitBinding];
    });
    Object.defineProperty(rv, "loadKitBindings", { configurable: true, get() { loaderReads += 1; return load; } });
    const originalCaps = rv.loadCapabilities;
    rv.loadCapabilities = (ids) => {
      Object.defineProperty(rv, "loadKitBindings", { value: () => { throw new Error("swapped loader must not run"); }, configurable: true });
      return originalCaps(ids);
    };
    const result = entry === "direct"
      ? revalidatePlanSnapshots(agentDag().nodes, rv)
      : acceptExternalPlan(agentDag(), CTX, deps);
    expect(result.ok).toBe(true);
    expect(loaderReads).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(fieldReads)).toEqual({ kitDigest: 1, csdUrl: 1, kernelId: 1, capabilityId: 1 });
  });

  it.each(["direct", "seam"])("propagates a thrown kit loader through %s revalidation", (entry) => {
    const { deps } = world();
    const failure = new Error("synthetic kit loader outage");
    deps.revalidation.loadKitBindings = () => { throw failure; };
    expect(() => entry === "direct"
      ? revalidatePlanSnapshots(agentDag().nodes, deps.revalidation)
      : acceptExternalPlan(agentDag(), CTX, deps)).toThrow(failure);
  });

  it.each([
    ["non-array answer", () => ({})],
    ["unreadable answer element", () => {
      const rows: LiveKitBinding[] = [binding()];
      Object.defineProperty(rows, 0, { get() { throw new Error("unreadable answer"); } });
      return rows;
    }],
  ])("makes kit nodes unavailable for a %s, leaving kit-less nodes current", (_name, answer) => {
    const { deps } = world();
    deps.revalidation.loadKitBindings = answer as RevalidationDeps["loadKitBindings"];
    expect(revalidatePlanSnapshots(agentDag().nodes, deps.revalidation).verdicts).toMatchObject([
      { nodeId: "mail", status: "current" },
      { nodeId: "print", status: "unavailable", reason: "malformed-live-row" },
    ]);
  });

  it("attributes an unreadable row to its capability without refusing another capability's valid kit", () => {
    const { deps, bindings } = world();
    const bad = binding();
    Object.defineProperty(bad, "kitDigest", { get() { throw new Error("unreadable row"); } });
    bindings[0] = bad;
    // Do not read the broken row in the stand-in's filter; the service owns the row read.
    deps.revalidation.loadKitBindings = () => bindings;
    const dag = agentDag();
    dag.nodes[0]!.kitDigest = OTHER_KIT;
    expect(revalidatePlanSnapshots(dag.nodes, deps.revalidation).verdicts).toMatchObject([
      { nodeId: "mail", status: "current" },
      { nodeId: "print", status: "unavailable", reason: "malformed-live-row" },
    ]);
  });
});

describe("the existing seam acceptance boundary remains intact", () => {
  it.each(["changed price", "rotated operator", "expired kernel"])("refuses %s at revalidation and leaves the loaded reservation issued", (change) => {
    const { deps, caps, kernels, record, loadReservation } = world();
    if (change === "changed price") caps[0]!.pricing = { currency: "USDC", baseCost: "7.00", minimum: "7.00" };
    if (change === "rotated operator") kernels[0]!.operatorAddress = A("cc");
    if (change === "expired kernel") kernels[0]!.status = "expired";
    const refusal = revalidationRefusal(acceptExternalPlan(agentDag(), CTX, deps));
    expect(refusal.verdicts).toMatchObject(change === "expired kernel"
      ? [{ nodeId: "print", status: "unavailable", reason: "kernel-not-online" }]
      : [{ nodeId: "print", status: "stale", diffs: [{ field: change === "changed price" ? "price" : "operator" }] }]);
    expect(loadReservation).toHaveBeenCalledTimes(1);
    expect(loadReservation.mock.results[0]!.value).toBe(record);
    expect(record).toMatchObject({ reservationId: "resv-1", state: "issued" });
  });

  it("accepts the same two-operator deal in both node orders and both edge orders", () => {
    let digest: string | undefined;
    for (const reverseNodes of [false, true]) {
      for (const reverseEdges of [false, true]) {
        const dag = agentDag();
        dag.nodes[0]!.kitDigest = OTHER_KIT;
        if (reverseNodes) dag.nodes.reverse();
        if (reverseEdges) dag.edges.reverse();
        const accepted = acceptExternalPlan(dag, CTX, world().deps);
        expect(accepted.ok).toBe(true);
        if (!accepted.ok) continue;
        digest ??= accepted.plan.acceptedDealDigest;
        expect(accepted.plan.acceptedDealDigest).toBe(digest);
        expect(accepted.plan.jobs).toHaveLength(2);
        expect(accepted.plan.jobs.map((j) => j.operator)).toEqual([OP_PRINT, OP_MAIL]);
        expect(accepted.plan.nodeToUnit.map((n) => n.nodeId).sort()).toEqual(dag.nodes.map((n) => n.nodeId).sort());
      }
    }
  });

  it("presents a stale kitDigest diff as a re-quote", () => {
    const { deps, bindings } = world();
    bindings[0] = binding({ kitDigest: OTHER_KIT });
    const dag = agentDag();
    const outcome = acceptExternalPlan(dag, CTX, deps);
    const presentation = presentPlan({ submission: dag, outcome, asOf: "2026-09-28T00:00:00.000Z" });
    expect(presentation.state).toBe("needs-requote");
    expect(presentation.nodes.find((n) => n.nodeId === "print")).toMatchObject({
      state: "stale", diffs: [{ field: "kitDigest", claimed: KIT, live: OTHER_KIT }],
    });
    expect(presentation.invalid).toBeUndefined();
  });
});

/** Byte-for-byte fixture and golden v2 fingerprint from submission-digest-fields.test.ts. */
function goldenSubmission(): ExternalPlanSubmission {
  return {
    requestId: "req-42", reservationId: "resv-1",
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
}

it("preserves the golden v2 fingerprint without a kit and covers an added kitDigest", () => {
  const golden = "0x4a3bcbeb6094a335b4323d5f289f3957bfc1fa9e059da77f007e552a46f42bae";
  const submission = goldenSubmission();
  expect(fingerprint(submission)).toBe(golden);
  submission.nodes[0]!.kitDigest = KIT;
  expect(fingerprint(submission)).not.toBe(golden);
  const firstKit = fingerprint(submission);
  submission.nodes[0]!.kitDigest = OTHER_KIT;
  expect(fingerprint(submission)).not.toBe(firstKit);
});
