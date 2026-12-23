import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import printAndMail from "../csds/document-print-and-mail.csd.json" with { type: "json" };
import printLeg from "../csds/document-print-leg.csd.json" with { type: "json" };
import { computeContractDigest } from "../csd/capability-contract-identity.js";
import { CsdSchema, type CSD } from "../csd/schema.js";
import { resolveAcceptedProgram } from "../evidence/committed-program.js";
import * as evidence from "../evidence/index.js";
import {
  checkPackageAgainstMap,
  requirementMapEntry,
  requirementsForTier,
  type RequirementMapEntry,
} from "../evidence/requirement-map.js";
import { compileTierLadder, PINNED_TIER_LADDER_DIGESTS } from "../evidence/tier-ladder.js";
import type { EvidenceEvent, EvidenceEventType } from "../types/evidence.js";
import { hashEvent } from "../util/canonical.js";

const NOW = 2_000;
const OTHER_PROGRAM_HASH = `0x${"a".repeat(64)}`;
const KERNEL = "kernel-synthetic-1";
const OTHER_KERNEL = "kernel-synthetic-2";
const LABEL = `0x${"1".repeat(64)}`;
const PROFILE = `0x${"2".repeat(64)}`;
const csd = (document: unknown = printLeg): CSD => CsdSchema.parse(structuredClone(document));

async function pinFor(document: CSD, tierKey = "tier1") {
  const name = document.url.split("/")[3]!;
  const accepted = resolveAcceptedProgram(name, tierKey);
  return {
    csdUrl: document.url,
    csdVersion: document.version,
    contractDigest: await computeContractDigest(document),
    ladderDigest: PINNED_TIER_LADDER_DIGESTS[document.url]!,
    tierKey,
    programHash: accepted.ok ? accepted.programHash : OTHER_PROGRAM_HASH,
    notBefore: NOW - 100,
    notAfter: NOW + 100,
  };
}

function stepFor(pin: Awaited<ReturnType<typeof pinFor>>, extra: Record<string, unknown> = {}) {
  return {
    nodeId: "node-print",
    tierKey: pin.tierKey,
    committedProgramHash: pin.programHash,
    kernelId: KERNEL,
    reclaimAt: 1_900_000_000n,
    ...extra,
  };
}

/** A synthetic definition that is not bundled anywhere: its own url and tiers. */
function syntheticDefinition(tiers: Record<string, unknown>): CSD {
  const document = csd();
  return CsdSchema.parse({
    ...document,
    url: "pcc://capabilities/synthetic-widget-press/v1",
    evidence: tiers,
  });
}

/** A proxy whose every trap is recorded and throws. */
function trappedProxy<T extends object>(target: T) {
  const trapped: string[] = [];
  const handler: ProxyHandler<T> = {};
  for (const trap of [
    "apply", "construct", "defineProperty", "deleteProperty", "get", "getOwnPropertyDescriptor",
    "getPrototypeOf", "has", "isExtensible", "ownKeys", "preventExtensions", "set", "setPrototypeOf",
  ] as const) {
    (handler as Record<string, unknown>)[trap] = () => {
      trapped.push(trap);
      throw new Error(`trap ${trap} ran`);
    };
  }
  return { proxy: new Proxy(target, handler), trapped };
}

function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

async function event(type: EvidenceEventType, options: { kernelId?: string; simulated?: boolean; payload?: Record<string, unknown> } = {}): Promise<EvidenceEvent> {
  const body = {
    type,
    timestamp: "2026-12-01T00:00:00.000Z",
    source: {
      deviceId: "printer-synthetic-1",
      deviceType: "controller" as const,
      kernelId: options.kernelId ?? KERNEL,
      ...(options.simulated === undefined ? {} : { simulated: options.simulated }),
    },
    payload: { jobId: "job-synthetic-1", ...options.payload },
  };
  return { id: `evt-${type}`, ...body, hash: await hashEvent(body) };
}

async function printLegTier1Entry(): Promise<RequirementMapEntry> {
  const document = csd();
  const pin = await pinFor(document);
  const result = await requirementMapEntry(stepFor(pin, { inputs: { labelHash: LABEL } }), pin, document, NOW);
  if (!result.ok) throw new Error(`print leg tier1 must map, got ${result.code}`);
  return result.entry;
}

async function printLegTier0Entry(): Promise<RequirementMapEntry> {
  const document = csd();
  const pin = await pinFor(document, "tier0");
  const result = await requirementMapEntry(stepFor(pin), pin, document, NOW);
  if (!result.ok) throw new Error(`print leg tier0 must map, got ${result.code}`);
  return result.entry;
}

async function completePackage(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "node-print",
    kernelId: KERNEL,
    labelHash: LABEL,
    events: [await event("execution_started"), await event("execution_completed")],
    ...overrides,
  };
}

describe("requirementsForTier", () => {
  it("maps a synthetic non-bundled definition's two tier-one primitives, in order", () => {
    const definition = syntheticDefinition({
      tier0: { description: "started", required: ["execution_started"], primitives: [{ id: "decl.self_attested" }] },
      tier1: {
        description: "completed",
        required: ["execution_started", "execution_completed"],
        primitives: [
          { id: "receipt.kernel_signed", bind: "execution_completed" },
          { id: "decl.self_attested" },
        ],
      },
    });
    const result = requirementsForTier(definition, "tier1");
    expect(result).toEqual({
      ok: true,
      kind: "required",
      requirements: [
        { requirementId: "tier1.0", evidenceTypeId: "receipt.kernel_signed", tier: 1 },
        { requirementId: "tier1.1", evidenceTypeId: "decl.self_attested", tier: 1 },
      ],
    });
    expect(isDeepFrozen(result)).toBe(true);
  });

  it("returns none-required only for an explicit empty primitives and required", () => {
    const definition = syntheticDefinition({ tier0: { description: "nothing", required: [], primitives: [] } });
    expect(requirementsForTier(definition, "tier0")).toEqual({ ok: true, kind: "none-required", requirements: [] });
  });

  it("refuses a tier with no primitives field as no-mapping, not none-required", () => {
    const definition = syntheticDefinition({ tier0: { description: "legacy", required: [] } });
    expect(requirementsForTier(definition, "tier0")).toEqual({ ok: false, code: "no-mapping" });
  });

  it("refuses empty primitives with a non-empty required as no-mapping", () => {
    const definition = syntheticDefinition({ tier0: { description: "unbound", required: ["execution_started"], primitives: [] } });
    expect(requirementsForTier(definition, "tier0")).toEqual({ ok: false, code: "no-mapping" });
  });

  it("refuses a missing tier and a definition with no evidence as no-mapping", () => {
    expect(requirementsForTier(csd(), "tier3")).toEqual({ ok: false, code: "no-mapping" });
    const { evidence: _evidence, ...bare } = csd();
    expect(requirementsForTier(bare, "tier0")).toEqual({ ok: false, code: "no-mapping" });
  });

  it.each(["Tier1", "tier01", 7, " tier1", "tier1 ", null])("refuses the malformed tier key %s as unsupported-tier", (key) => {
    expect(requirementsForTier(csd(), key)).toEqual({ ok: false, code: "unsupported-tier" });
  });

  it.each([
    ["undefined", () => undefined],
    ["a string", () => "definition"],
    ["a document missing required fields", () => ({ url: printLeg.url })],
    ["a class instance", () => Object.assign(new (class Definition {})(), csd())],
  ])("refuses %s as invalid-definition", (_description, make) => {
    expect(requirementsForTier(make(), "tier1")).toEqual({ ok: false, code: "invalid-definition" });
  });

  it("refuses a getter and a proxy without running either", () => {
    const document = csd();
    const getter = vi.fn(() => document.evidence);
    Object.defineProperty(document, "evidence", { enumerable: true, get: getter });
    expect(requirementsForTier(document, "tier1")).toEqual({ ok: false, code: "invalid-definition" });
    expect(getter).not.toHaveBeenCalled();

    const { proxy, trapped } = trappedProxy(csd());
    expect(requirementsForTier(proxy, "tier1")).toEqual({ ok: false, code: "invalid-definition" });
    expect(trapped).toEqual([]);
  });

  it("refuses a proxy nested in the evidence without running it", () => {
    const document = csd();
    const { proxy, trapped } = trappedProxy(document.evidence!.tier1!);
    document.evidence!.tier1 = proxy;
    expect(requirementsForTier(document, "tier1")).toEqual({ ok: false, code: "invalid-definition" });
    expect(trapped).toEqual([]);
  });
});

describe("requirementMapEntry", () => {
  it("maps the two bundled tier-zero pins to entries from their own definitions", async () => {
    const leg = csd();
    const mail = csd(printAndMail);
    const legPin = await pinFor(leg, "tier0");
    const mailPin = await pinFor(mail, "tier0");
    const legResult = await requirementMapEntry(stepFor(legPin), legPin, leg, NOW);
    const mailResult = await requirementMapEntry({ ...stepFor(mailPin), nodeId: "node-mail" }, mailPin, mail, NOW);
    if (!legResult.ok || !mailResult.ok) throw new Error("both tier-zero pins must map");

    for (const [result, document] of [[legResult, leg], [mailResult, mail]] as const) {
      const own = requirementsForTier(document, "tier0");
      if (!own.ok) throw new Error("tier0 must map");
      expect(result.entry.requirements).toEqual(own.requirements);
      expect(result.entry.requiredEventTypes).toEqual((await compileTierLadder(document)).tiers[0]!.requiredEventTypes);
      expect(result.entry.contractDigest).toBe(await computeContractDigest(document));
      expect(result.entry.programHash).toBeNull();
      expect(result.entry.independence).toEqual([]);
    }
    expect(legResult.entry.contractDigest).not.toBe(mailResult.entry.contractDigest);
    expect(legResult.entry.requiredEventTypes).toEqual([["execution_started"]]);
    expect(mailResult.entry.requiredEventTypes).toEqual([]);
  });

  it("returns every entry field, deeply frozen", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const result = await requirementMapEntry(
      stepFor(pin, { measurementProfileDigest: PROFILE, inputs: { labelHash: LABEL, measurementProfileDigest: PROFILE } }),
      pin, document, NOW,
    );
    expect(result).toEqual({
      ok: true,
      entry: {
        nodeId: "node-print",
        csdUrl: printLeg.url,
        csdVersion: printLeg.version,
        contractDigest: pin.contractDigest,
        tierKey: "tier1",
        tier: 1,
        kernelId: KERNEL,
        requirementKind: "required",
        requirements: [{ requirementId: "tier1.0", evidenceTypeId: "receipt.kernel_signed", tier: 1 }],
        requiredEventTypes: [["execution_completed"], ["execution_started"]],
        independence: [],
        measurementProfileDigest: PROFILE,
        deadline: "1900000000",
        programHash: pin.programHash,
        labelHash: LABEL,
      },
    });
    expect(isDeepFrozen(result)).toBe(true);
  });

  it("writes reclaimAt as the same canonical decimal from a bigint, a safe integer and a decimal string", async () => {
    const document = csd();
    const pin = await pinFor(document);
    for (const reclaimAt of [1_900_000_000n, 1_900_000_000, "1900000000"]) {
      const result = await requirementMapEntry(stepFor(pin, { reclaimAt }), pin, document, NOW);
      expect(result).toMatchObject({ ok: true, entry: { deadline: "1900000000", labelHash: null, measurementProfileDigest: null } });
    }
  });

  it("refuses each definition paired with the other's pin as definition-not-pinned", async () => {
    const leg = csd();
    const mail = csd(printAndMail);
    const legPin = await pinFor(leg, "tier0");
    const mailPin = await pinFor(mail, "tier0");
    expect(await requirementMapEntry(stepFor(mailPin), mailPin, leg, NOW)).toEqual({ ok: false, code: "definition-not-pinned" });
    expect(await requirementMapEntry(stepFor(legPin), legPin, mail, NOW)).toEqual({ ok: false, code: "definition-not-pinned" });
  });

  it("passes the resolver's refusals through unchanged", async () => {
    const document = csd();
    const pin = await pinFor(document, "tier0");
    expect(await requirementMapEntry(stepFor(pin), pin, undefined, NOW)).toEqual({ ok: false, code: "invalid-input" });
    expect(await requirementMapEntry(stepFor(pin), pin, document, pin.notAfter)).toEqual({ ok: false, code: "expired" });
    const edited = csd();
    edited.evidence!.tier0!.primitives = [];
    expect(await requirementMapEntry(stepFor(pin), pin, edited, NOW)).toEqual({ ok: false, code: "evidence-requirements-changed" });
    expect(await requirementMapEntry(stepFor(pin), { ...pin, extra: undefined }, document, NOW)).toEqual({ ok: false, code: "invalid-pin" });
    expect(await requirementMapEntry(stepFor(pin), null, document, NOW)).toEqual({ ok: false, code: "invalid-pin" });
  });

  it("refuses a print-and-mail tier-two pin as unsupported-tier", async () => {
    const document = csd(printAndMail);
    const pin = await pinFor(document, "tier2");
    expect(await evidence.resolvePinnedDefinition(pin, document, NOW)).toMatchObject({ ok: true });
    expect(await requirementMapEntry(stepFor(pin), pin, document, NOW)).toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("refuses a tier-one step under a tier-zero pin as tier-mismatch", async () => {
    const document = csd();
    const pin = await pinFor(document, "tier0");
    expect(await requirementMapEntry(stepFor(pin, { tierKey: "tier1" }), pin, document, NOW)).toEqual({ ok: false, code: "tier-mismatch" });
  });

  it("refuses a step whose program hash is not the resolved one as program-mismatch", async () => {
    const document = csd();
    const pin = await pinFor(document);
    expect(await requirementMapEntry(stepFor(pin, { committedProgramHash: OTHER_PROGRAM_HASH }), pin, document, NOW))
      .toEqual({ ok: false, code: "program-mismatch" });
    expect(await requirementMapEntry(stepFor(pin, { committedProgramHash: null }), pin, document, NOW))
      .toEqual({ ok: false, code: "program-mismatch" });
    const tier0Pin = await pinFor(document, "tier0");
    expect(await requirementMapEntry(stepFor(tier0Pin, { committedProgramHash: OTHER_PROGRAM_HASH }), tier0Pin, document, NOW))
      .toEqual({ ok: false, code: "program-mismatch" });
  });

  it.each([
    ["no nodeId", { nodeId: undefined }],
    ["an empty kernelId", { kernelId: "" }],
    ["a malformed tier key", { tierKey: "Tier1" }],
    ["a malformed program hash", { committedProgramHash: "0x1234" }],
    ["a zero reclaimAt", { reclaimAt: 0n }],
    ["a uint64-overflowing reclaimAt", { reclaimAt: 1n << 64n }],
    ["a fractional reclaimAt", { reclaimAt: 1.5 }],
    ["a noncanonical decimal reclaimAt", { reclaimAt: "01900000000" }],
    ["a malformed profile digest", { measurementProfileDigest: "0xABC" }],
    ["conflicting profile digests", { measurementProfileDigest: PROFILE, inputs: { measurementProfileDigest: `0x${"3".repeat(64)}` } }],
    ["an empty labelHash", { inputs: { labelHash: "" } }],
    ["non-object inputs", { inputs: "label" }],
  ])("refuses a step with %s as invalid-step", async (_description, change) => {
    const document = csd();
    const pin = await pinFor(document);
    const step: Record<string, unknown> = { ...stepFor(pin), ...change };
    if (Object.hasOwn(change, "nodeId") && change.nodeId === undefined) delete step.nodeId;
    expect(await requirementMapEntry(step, pin, document, NOW)).toEqual({ ok: false, code: "invalid-step" });
  });

  it("refuses getters and proxies in the step, pin and definition without running them", async () => {
    const document = csd();
    const pin = await pinFor(document);

    const step = stepFor(pin);
    const getter = vi.fn(() => KERNEL);
    Object.defineProperty(step, "kernelId", { enumerable: true, get: getter });
    expect(await requirementMapEntry(step, pin, document, NOW)).toEqual({ ok: false, code: "invalid-step" });
    expect(getter).not.toHaveBeenCalled();

    const stepProxy = trappedProxy(stepFor(pin));
    expect(await requirementMapEntry(stepProxy.proxy, pin, document, NOW)).toEqual({ ok: false, code: "invalid-step" });
    expect(stepProxy.trapped).toEqual([]);

    const pinProxy = trappedProxy({ ...pin });
    expect(await requirementMapEntry(stepFor(pin), pinProxy.proxy, document, NOW)).toEqual({ ok: false, code: "invalid-pin" });
    expect(pinProxy.trapped).toEqual([]);

    const definitionProxy = trappedProxy(csd());
    expect(await requirementMapEntry(stepFor(pin), pin, definitionProxy.proxy, NOW)).toEqual({ ok: false, code: "invalid-input" });
    expect(definitionProxy.trapped).toEqual([]);
  });

  it("gives deep-equal results for the same call twice", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const step = stepFor(pin, { inputs: { labelHash: LABEL } });
    expect(await requirementMapEntry(step, pin, document, NOW)).toEqual(await requirementMapEntry(step, pin, document, NOW));
    expect(requirementsForTier(document, "tier1")).toEqual(requirementsForTier(document, "tier1"));
  });

  it("keeps no definition JSON, name or url of its own", () => {
    const source = readFileSync(fileURLToPath(new URL("../evidence/requirement-map.ts", import.meta.url)), "utf8");
    expect(source).not.toContain("csds/");
    expect(source).not.toContain(".json");
    expect(source).not.toContain("pcc://capabilities/");
    expect(source).not.toContain("document-print");
  });

  it("is exported through the evidence entry point", () => {
    expect(evidence.requirementsForTier).toBe(requirementsForTier);
    expect(evidence.requirementMapEntry).toBe(requirementMapEntry);
    expect(evidence.checkPackageAgainstMap).toBe(checkPackageAgainstMap);
  });
});

describe("checkPackageAgainstMap", () => {
  it("is met by kernel-hashed start and completion events on the mapped kernel and label", async () => {
    const entry = await printLegTier1Entry();
    const verdicts = checkPackageAgainstMap([entry], [await completePackage()]);
    expect(verdicts).toEqual([{ nodeId: "node-print", verdict: "met" }]);
    expect(isDeepFrozen(verdicts)).toBe(true);
  });

  it("reports a node with no package as missing-step", async () => {
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [])).toEqual([{ nodeId: "node-print", verdict: "missing-step" }]);
  });

  it("reports another kernel as substituted-device", async () => {
    const pkg = await completePackage({ kernelId: OTHER_KERNEL });
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [pkg])).toEqual([{ nodeId: "node-print", verdict: "substituted-device" }]);
  });

  it("reports a changed or absent label as label-mismatch", async () => {
    const entry = await printLegTier1Entry();
    const { labelHash: _label, ...unlabelled } = await completePackage();
    expect(checkPackageAgainstMap([entry], [await completePackage({ labelHash: `0x${"9".repeat(64)}` })]))
      .toEqual([{ nodeId: "node-print", verdict: "label-mismatch" }]);
    expect(checkPackageAgainstMap([entry], [unlabelled])).toEqual([{ nodeId: "node-print", verdict: "label-mismatch" }]);
    expect(checkPackageAgainstMap([entry], [await completePackage({ labelHash: null })])).toEqual([{ nodeId: "node-print", verdict: "label-mismatch" }]);
  });

  it("reports an empty or absent event list as no-evidence", async () => {
    const entry = await printLegTier1Entry();
    const { events: _events, ...eventless } = await completePackage();
    expect(checkPackageAgainstMap([entry], [await completePackage({ events: [] })])).toEqual([{ nodeId: "node-print", verdict: "no-evidence" }]);
    expect(checkPackageAgainstMap([entry], [eventless])).toEqual([{ nodeId: "node-print", verdict: "no-evidence" }]);
  });

  it("reports a dropped completion as missing-evidence with its group", async () => {
    const pkg = await completePackage({ events: [await event("execution_started")] });
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [pkg]))
      .toEqual([{ nodeId: "node-print", verdict: "missing-evidence", missing: ["execution_completed"] }]);
  });

  it("reports a mock or simulated event as simulated, never met", async () => {
    const entry = await printLegTier1Entry();
    const tier0 = await printLegTier0Entry();
    const mock = await completePackage({
      events: [await event("execution_started"), await event("execution_completed", { payload: { mock: true } })],
    });
    const simulated = await completePackage({
      events: [await event("execution_started", { simulated: true }), await event("execution_completed")],
    });
    const incomplete = await completePackage({ events: [await event("execution_started", { simulated: true })] });
    expect(checkPackageAgainstMap([entry], [mock])).toEqual([{ nodeId: "node-print", verdict: "simulated" }]);
    expect(checkPackageAgainstMap([entry], [simulated])).toEqual([{ nodeId: "node-print", verdict: "simulated" }]);
    expect(checkPackageAgainstMap([entry], [incomplete])).toEqual([{ nodeId: "node-print", verdict: "simulated" }]);
    expect(checkPackageAgainstMap([tier0], [incomplete])).toEqual([{ nodeId: "node-print", verdict: "simulated" }]);
    expect(checkPackageAgainstMap([tier0], [{ ...incomplete, events: [await event("execution_started")] }]))
      .toEqual([{ nodeId: "node-print", verdict: "met" }]);
  });

  it("reports an extra package for an unknown node as unmapped-package", async () => {
    const extra = await completePackage({ nodeId: "node-unknown" });
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [await completePackage(), extra]))
      .toEqual([{ nodeId: "node-print", verdict: "unmapped-package" }]);
  });

  it("keeps missing-step ahead of unmapped-package, and verdicts in entry order", async () => {
    const entry = await printLegTier1Entry();
    const other = { ...entry, nodeId: "node-second" };
    expect(checkPackageAgainstMap([other, entry], [await completePackage({ nodeId: "node-unknown" })])).toEqual([
      { nodeId: "node-second", verdict: "missing-step" },
      { nodeId: "node-print", verdict: "missing-step" },
    ]);
    expect(checkPackageAgainstMap([other, entry], [await completePackage()])).toEqual([
      { nodeId: "node-second", verdict: "missing-step" },
      { nodeId: "node-print", verdict: "met" },
    ]);
  });

  it("treats a none-required entry with no events as met", () => {
    const entry = {
      nodeId: "node-declared", kernelId: KERNEL, requirementKind: "none-required",
      requiredEventTypes: [], independence: [], labelHash: null,
    };
    expect(checkPackageAgainstMap([entry], [{ nodeId: "node-declared", kernelId: KERNEL, events: [] }]))
      .toEqual([{ nodeId: "node-declared", verdict: "met" }]);
  });

  it("requires the independence provenance an entry names", async () => {
    const entry = {
      nodeId: "node-mail", kernelId: KERNEL, requirementKind: "required",
      requiredEventTypes: [["courier_pickup_confirmed"]],
      independence: [{ stageId: "mail", eventType: "courier_pickup_confirmed", allowedProvenance: ["independent_carrier_scan"] }],
      labelHash: null,
    };
    const selfReported = { nodeId: "node-mail", kernelId: KERNEL, events: [await event("courier_pickup_confirmed")] };
    const scanned = {
      nodeId: "node-mail", kernelId: KERNEL,
      events: [await event("courier_pickup_confirmed", { payload: { provenance: "independent_carrier_scan" } })],
    };
    expect(checkPackageAgainstMap([entry], [selfReported]))
      .toEqual([{ nodeId: "node-mail", verdict: "missing-evidence", missing: ["courier_pickup_confirmed"] }]);
    expect(checkPackageAgainstMap([entry], [scanned])).toEqual([{ nodeId: "node-mail", verdict: "met" }]);
  });

  it("refuses getters and proxies in packages and entries without reading them", async () => {
    const entry = await printLegTier1Entry();
    const pkg = await completePackage();
    const getter = vi.fn(() => KERNEL);
    Object.defineProperty(pkg, "kernelId", { enumerable: true, get: getter });
    expect(checkPackageAgainstMap([entry], [pkg])).toEqual([{ nodeId: "node-print", verdict: "invalid-input" }]);
    expect(getter).not.toHaveBeenCalled();

    const packageProxy = trappedProxy(await completePackage());
    expect(checkPackageAgainstMap([entry], [packageProxy.proxy])).toEqual([{ nodeId: "node-print", verdict: "invalid-input" }]);
    expect(packageProxy.trapped).toEqual([]);

    const listProxy = trappedProxy([await completePackage()]);
    expect(checkPackageAgainstMap([entry], listProxy.proxy)).toEqual([{ nodeId: "node-print", verdict: "invalid-input" }]);
    expect(listProxy.trapped).toEqual([]);

    const entriesProxy = trappedProxy([entry]);
    expect(checkPackageAgainstMap(entriesProxy.proxy, [await completePackage()])).toEqual([{ nodeId: null, verdict: "invalid-input" }]);
    expect(entriesProxy.trapped).toEqual([]);
  });

  it("never throws on malformed input", async () => {
    const entry = await printLegTier1Entry();
    for (const [entries, packages] of [
      [undefined, undefined], [null, []], ["entries", []], [[entry], "packages"], [[entry], [null]],
      [[{ nodeId: 7 }], []], [[entry], [{ nodeId: "node-print", kernelId: KERNEL, events: [{ type: 1 }] }]],
    ] as const) {
      expect(() => checkPackageAgainstMap(entries, packages)).not.toThrow();
      const verdicts = checkPackageAgainstMap(entries, packages);
      expect(verdicts.length).toBeGreaterThan(0);
      expect(verdicts.every((v) => v.verdict === "invalid-input")).toBe(true);
    }
  });
});
