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
  EVIDENCE_FORMAT_V1,
  requirementMapEntry,
  requirementsForTier,
  type RequirementMapEntry,
  type RequirementMapFailureCode,
} from "../evidence/requirement-map.js";
import { compileTierLadder, PINNED_TIER_LADDER_DIGESTS } from "../evidence/tier-ladder.js";
import type { EvidenceEvent, EvidenceEventType } from "../types/evidence.js";
import { hashEvent } from "../util/canonical.js";

const NOW = 2_000;
const OTHER_PROGRAM_HASH = `0x${"a".repeat(64)}`;
const KERNEL = "kernel-synthetic-1";
const OTHER_KERNEL = "kernel-synthetic-2";
const OPERATOR = "operator-synthetic-1";
const OTHER_OPERATOR = "operator-synthetic-2";
const LABEL = `0x${"1".repeat(64)}`;
const PROFILE = `0x${"2".repeat(64)}`;
const OTHER_PROFILE = `0x${"3".repeat(64)}`;
/** 1900000000 UTC seconds, the deadline every entry here carries. */
const DEADLINE_ISO = "2030-03-17T17:46:40.000Z";
const JUST_BEFORE_DEADLINE = "2030-03-17T17:46:39.999Z";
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
    operatorId: OPERATOR,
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

async function event(
  type: EvidenceEventType,
  options: { kernelId?: string; simulated?: boolean; payload?: Record<string, unknown>; timestamp?: string } = {},
): Promise<EvidenceEvent> {
  const body = {
    type,
    timestamp: options.timestamp ?? "2026-12-01T00:00:00.000Z",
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

async function profiledTier1Entry(): Promise<RequirementMapEntry> {
  const document = csd();
  const pin = await pinFor(document);
  const result = await requirementMapEntry(
    stepFor(pin, { measurementProfileDigest: PROFILE, inputs: { labelHash: LABEL } }), pin, document, NOW,
  );
  if (!result.ok) throw new Error(`profiled print leg tier1 must map, got ${result.code}`);
  return result.entry;
}

async function completePackage(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: "node-print",
    kernelId: KERNEL,
    operatorId: OPERATOR,
    evidenceFormat: 1,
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
  it("maps the print-leg tier-zero pin to an entry from its own definition, with no absent types", async () => {
    const leg = csd();
    const legPin = await pinFor(leg, "tier0");
    const legResult = await requirementMapEntry(stepFor(legPin), legPin, leg, NOW);
    if (!legResult.ok) throw new Error("the print-leg tier-zero pin must map");
    const own = requirementsForTier(leg, "tier0");
    if (!own.ok) throw new Error("tier0 must map");
    expect(legResult.entry.requirements).toEqual(own.requirements);
    expect(legResult.entry.requiredEventTypes).toEqual((await compileTierLadder(leg)).tiers[0]!.requiredEventTypes);
    expect(legResult.entry.requiredEventTypes).toEqual([["execution_started"]]);
    expect(legResult.entry.contractDigest).toBe(await computeContractDigest(leg));
    expect(legResult.entry.programHash).toBeNull();
    expect(legResult.entry.independence).toEqual([]);
    expect(legResult.entry.absentEventTypes).toEqual([]);
  });

  it("refuses the print-and-mail tier-zero pin as unsupported-tier: its non-event requirements cannot be proven by events", async () => {
    const mail = csd(printAndMail);
    const mailPin = await pinFor(mail, "tier0");
    expect(await evidence.resolvePinnedDefinition(mailPin, mail, NOW)).toMatchObject({ ok: true });
    expect((await compileTierLadder(mail)).tiers[0]!.nonEventRequirements).toEqual(["jobId", "pageCount", "timestamp"]);
    expect(await requirementMapEntry({ ...stepFor(mailPin), nodeId: "node-mail" }, mailPin, mail, NOW))
      .toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("reads each definition's own tier one: print-leg and print-and-mail give different requirement lists", () => {
    const leg = requirementsForTier(csd(), "tier1");
    const mail = requirementsForTier(csd(printAndMail), "tier1");
    expect(leg).toEqual({
      ok: true,
      kind: "required",
      requirements: [{ requirementId: "tier1.0", evidenceTypeId: "receipt.kernel_signed", tier: 1 }],
    });
    expect(mail).toEqual({
      ok: true,
      kind: "required",
      requirements: [
        { requirementId: "tier1.0", evidenceTypeId: "machine.execution_log", tier: 1 },
        { requirementId: "tier1.1", evidenceTypeId: "machine.execution_log", tier: 1 },
        { requirementId: "tier1.2", evidenceTypeId: "receipt.kernel_signed", tier: 1 },
        { requirementId: "tier1.3", evidenceTypeId: "artifact.hash", tier: 1 },
      ],
    });
    expect(leg).not.toEqual(mail);
  });

  it("maps a step and pin whose program hash has uppercase hex digits, keeping the lowercase registry hash", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const accepted = resolveAcceptedProgram("document-print-leg", "tier1");
    if (!accepted.ok || accepted.programHash === null) throw new Error("print leg tier1 has a registry program");
    const upper = `0x${accepted.programHash.slice(2).toUpperCase()}` as `0x${string}`;
    expect(upper).not.toBe(accepted.programHash);
    const upperPin = { ...pin, programHash: upper };
    const result = await requirementMapEntry(stepFor(upperPin), upperPin, document, NOW);
    expect(result).toMatchObject({ ok: true, entry: { programHash: accepted.programHash } });
    if (!result.ok) throw new Error("must map");
    expect(result.entry.programHash).toBe(accepted.programHash.toLowerCase());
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
        producer: { kernelId: KERNEL, operatorId: OPERATOR },
        evidenceFormat: 1,
        requirementKind: "required",
        requirements: [{ requirementId: "tier1.0", evidenceTypeId: "receipt.kernel_signed", tier: 1 }],
        requiredEventTypes: [["execution_completed"], ["execution_started"]],
        independence: [],
        absentEventTypes: ["execution_failed"],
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
    ["no operatorId", { operatorId: undefined }],
    ["an empty operatorId", { operatorId: "" }],
    ["a non-string operatorId", { operatorId: 7 }],
    ["an independentVerifier with an empty kernelId", { independentVerifier: { kernelId: "" } }],
    ["an independentVerifier with an empty operatorId", { independentVerifier: { kernelId: OTHER_KERNEL, operatorId: "" } }],
    ["an independentVerifier with an extra key", {
      independentVerifier: { kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR, service: "carrier" },
    }],
    ["a null independentVerifier", { independentVerifier: null }],
    ["a string independentVerifier", { independentVerifier: OTHER_KERNEL }],
  ])("refuses a step with %s as invalid-step", async (_description, change) => {
    const document = csd();
    const pin = await pinFor(document);
    const step: Record<string, unknown> = { ...stepFor(pin), ...change };
    for (const key of ["nodeId", "operatorId"]) {
      if (Object.hasOwn(change, key) && (change as Record<string, unknown>)[key] === undefined) delete step[key];
    }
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

  it("records the print-leg tier-one producer as the step's kernel and operator, with no independence", async () => {
    const entry = await printLegTier1Entry();
    expect(entry.producer).toEqual({ kernelId: KERNEL, operatorId: OPERATOR });
    expect(entry.producer.kernelId).toBe(entry.kernelId);
    expect(entry.independence).toEqual([]);
    expect(isDeepFrozen(entry)).toBe(true);
  });

  it("ignores an independentVerifier when the program has no independence stage", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const result = await requirementMapEntry(
      stepFor(pin, { independentVerifier: { kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR } }), pin, document, NOW,
    );
    expect(result).toMatchObject({ ok: true, entry: { producer: { kernelId: KERNEL, operatorId: OPERATOR }, independence: [] } });
  });

  it("refuses a getter on the step's independentVerifier without running it", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const verifier = { kernelId: OTHER_KERNEL } as Record<string, unknown>;
    const getter = vi.fn(() => OTHER_OPERATOR);
    Object.defineProperty(verifier, "operatorId", { enumerable: true, get: getter });
    expect(await requirementMapEntry(stepFor(pin, { independentVerifier: verifier }), pin, document, NOW))
      .toEqual({ ok: false, code: "invalid-step" });
    expect(getter).not.toHaveBeenCalled();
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

/** A hand-built entry with one courier_pickup_confirmed independence stage, produced by KERNEL / OPERATOR. */
function mailEntry(verifier: { kernelId: string; operatorId: string } | null) {
  return {
    nodeId: "node-mail", kernelId: KERNEL, producer: { kernelId: KERNEL, operatorId: OPERATOR },
    evidenceFormat: 1,
    requirementKind: "required",
    requiredEventTypes: [["courier_pickup_confirmed"]],
    independence: [{
      stageId: "mail", eventType: "courier_pickup_confirmed", allowedProvenance: ["independent_carrier_scan"], verifier,
    }],
    absentEventTypes: [],
    labelHash: null,
    deadline: "1900000000",
    measurementProfileDigest: null,
  };
}

function mailPackage(events: EvidenceEvent[], overrides: Record<string, unknown> = {}) {
  return { nodeId: "node-mail", kernelId: KERNEL, operatorId: OPERATOR, evidenceFormat: 1, events, ...overrides };
}

/** A courier_pickup_confirmed event on `kernelId` carrying the independent carrier scan label. */
function scan(kernelId: string) {
  return event("courier_pickup_confirmed", { kernelId, payload: { provenance: "independent_carrier_scan" } });
}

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
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [await completePackage(), extra])).toEqual([
      { nodeId: "node-print", verdict: "unmapped-package" },
      { nodeId: "node-unknown", verdict: "unmapped-package" },
    ]);
  });

  it("keeps missing-step ahead of unmapped-package, and verdicts in entry order", async () => {
    const entry = await printLegTier1Entry();
    const other = { ...entry, nodeId: "node-second" };
    expect(checkPackageAgainstMap([other, entry], [await completePackage({ nodeId: "node-unknown" })])).toEqual([
      { nodeId: "node-second", verdict: "missing-step" },
      { nodeId: "node-print", verdict: "missing-step" },
      { nodeId: "node-unknown", verdict: "unmapped-package" },
    ]);
    expect(checkPackageAgainstMap([other, entry], [await completePackage()])).toEqual([
      { nodeId: "node-second", verdict: "missing-step" },
      { nodeId: "node-print", verdict: "met" },
    ]);
  });

  it("treats a none-required entry with no events as met", () => {
    const entry = {
      nodeId: "node-declared", kernelId: KERNEL, producer: { kernelId: KERNEL, operatorId: OPERATOR },
      evidenceFormat: 1,
      requirementKind: "none-required",
      requiredEventTypes: [], independence: [], absentEventTypes: [], labelHash: null,
      deadline: "1900000000", measurementProfileDigest: null,
    };
    expect(checkPackageAgainstMap([entry], [{ nodeId: "node-declared", kernelId: KERNEL, operatorId: OPERATOR, evidenceFormat: 1, events: [] }]))
      .toEqual([{ nodeId: "node-declared", verdict: "met" }]);
  });

  it("requires the independence provenance an entry names", async () => {
    const entry = mailEntry({ kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR });
    const selfReported = mailPackage([await event("courier_pickup_confirmed", { kernelId: OTHER_KERNEL })]);
    const scanned = mailPackage([await scan(OTHER_KERNEL)]);
    expect(checkPackageAgainstMap([entry], [selfReported]))
      .toEqual([{ nodeId: "node-mail", verdict: "missing-evidence", missing: ["courier_pickup_confirmed"] }]);
    expect(checkPackageAgainstMap([entry], [scanned])).toEqual([{ nodeId: "node-mail", verdict: "met" }]);
  });

  it("reports a package holding a program-forbidden event as forbidden-evidence, and met without it", async () => {
    const entry = await printLegTier1Entry();
    expect(entry.absentEventTypes).toEqual(["execution_failed"]);
    const failed = await completePackage({
      events: [await event("execution_started"), await event("execution_completed"), await event("execution_failed")],
    });
    expect(checkPackageAgainstMap([entry], [failed]))
      .toEqual([{ nodeId: "node-print", verdict: "forbidden-evidence", present: ["execution_failed"] }]);
    expect(checkPackageAgainstMap([entry], [await completePackage()])).toEqual([{ nodeId: "node-print", verdict: "met" }]);
  });

  it("reads the device from the events: another kernel in an event's source or payload is substituted-device", async () => {
    const entry = await printLegTier1Entry();
    const bySource = await completePackage({
      events: [await event("execution_started"), await event("execution_completed", { kernelId: OTHER_KERNEL })],
    });
    const byPayload = await completePackage({
      events: [await event("execution_started"), await event("execution_completed", { payload: { kernelId: OTHER_KERNEL } })],
    });
    expect(bySource.kernelId).toBe(KERNEL);
    expect(byPayload.kernelId).toBe(KERNEL);
    expect(checkPackageAgainstMap([entry], [bySource])).toEqual([{ nodeId: "node-print", verdict: "substituted-device" }]);
    expect(checkPackageAgainstMap([entry], [byPayload])).toEqual([{ nodeId: "node-print", verdict: "substituted-device" }]);
    const samePayload = await completePackage({
      events: [await event("execution_started"), await event("execution_completed", { payload: { kernelId: KERNEL } })],
    });
    expect(checkPackageAgainstMap([entry], [samePayload])).toEqual([{ nodeId: "node-print", verdict: "met" }]);
  });

  it("refuses an event with no source.kernelId as invalid-input", async () => {
    const entry = await printLegTier1Entry();
    const kernelless = await event("execution_completed");
    delete (kernelless.source as { kernelId?: string }).kernelId;
    const { source: _source, ...sourceless } = await event("execution_completed");
    const emptyKernel = await event("execution_completed", { kernelId: "" });
    for (const bad of [kernelless, sourceless, emptyKernel]) {
      const pkg = await completePackage({ events: [await event("execution_started"), bad] });
      expect(checkPackageAgainstMap([entry], [pkg])).toEqual([{ nodeId: "node-print", verdict: "invalid-input" }]);
    }
  });

  it("is never empty: no entries give no-steps, then one unmapped-package per readable package", async () => {
    expect(checkPackageAgainstMap([], [])).toEqual([{ nodeId: null, verdict: "no-steps" }]);
    expect(checkPackageAgainstMap([], [await completePackage()])).toEqual([
      { nodeId: null, verdict: "no-steps" },
      { nodeId: "node-print", verdict: "unmapped-package" },
    ]);
    const unreadable = checkPackageAgainstMap([], [null]);
    expect(unreadable.length).toBeGreaterThan(0);
    expect(unreadable.some((v) => v.verdict === "met")).toBe(false);
    expect(unreadable).toEqual([{ nodeId: null, verdict: "no-steps" }, { nodeId: null, verdict: "invalid-input" }]);
  });

  it("reports a second package for one node as unmapped-package, after the entry verdict", async () => {
    const entry = await printLegTier1Entry();
    expect(checkPackageAgainstMap([entry], [await completePackage(), await completePackage()])).toEqual([
      { nodeId: "node-print", verdict: "unmapped-package" },
      { nodeId: "node-print", verdict: "unmapped-package" },
    ]);
  });

  it("refuses an entry without a well-formed absentEventTypes as invalid-input", async () => {
    const entry = await printLegTier1Entry();
    const { absentEventTypes: _absent, ...withoutAbsent } = entry;
    for (const bad of [withoutAbsent, { ...entry, absentEventTypes: [""] }, { ...entry, absentEventTypes: "execution_failed" }]) {
      expect(checkPackageAgainstMap([bad], [await completePackage()])).toEqual([
        { nodeId: null, verdict: "invalid-input" },
        { nodeId: "node-print", verdict: "unmapped-package" },
      ]);
    }
  });

  it("refuses a package without a non-empty string operatorId as invalid-input", async () => {
    const entry = await printLegTier1Entry();
    const { operatorId: _operator, ...operatorless } = await completePackage();
    for (const bad of [operatorless, await completePackage({ operatorId: "" }), await completePackage({ operatorId: 7 })]) {
      expect(checkPackageAgainstMap([entry], [bad])).toEqual([{ nodeId: "node-print", verdict: "invalid-input" }]);
    }
  });

  it("reports a package from another operator as substituted-producer", async () => {
    const entry = await printLegTier1Entry();
    expect(checkPackageAgainstMap([entry], [await completePackage({ operatorId: OTHER_OPERATOR })]))
      .toEqual([{ nodeId: "node-print", verdict: "substituted-producer" }]);
  });

  it("keeps substituted-device ahead of substituted-producer, and substituted-producer ahead of label-mismatch", async () => {
    const entry = await printLegTier1Entry();
    expect(checkPackageAgainstMap([entry], [await completePackage({ kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR })]))
      .toEqual([{ nodeId: "node-print", verdict: "substituted-device" }]);
    expect(checkPackageAgainstMap([entry], [await completePackage({ operatorId: OTHER_OPERATOR, labelHash: null })]))
      .toEqual([{ nodeId: "node-print", verdict: "substituted-producer" }]);
  });

  it("refuses an entry without a producer on its kernel as invalid-input", async () => {
    const entry = await printLegTier1Entry();
    const { producer: _producer, ...producerless } = entry;
    for (const bad of [
      producerless,
      { ...entry, producer: null },
      { ...entry, producer: { kernelId: OTHER_KERNEL, operatorId: OPERATOR } },
      { ...entry, producer: { kernelId: KERNEL, operatorId: "" } },
      { ...entry, producer: { kernelId: KERNEL } },
      { ...entry, producer: { kernelId: KERNEL, operatorId: OPERATOR, service: "print" } },
    ]) {
      expect(checkPackageAgainstMap([bad], [await completePackage()])).toEqual([
        { nodeId: null, verdict: "invalid-input" },
        { nodeId: "node-print", verdict: "unmapped-package" },
      ]);
    }
  });

  it("refuses an independence item without a null or well-formed verifier as invalid-input", async () => {
    const entry = mailEntry({ kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR });
    const stage = entry.independence[0]!;
    const { verifier: _verifier, ...verifierless } = stage;
    for (const badStage of [
      verifierless,
      { ...stage, verifier: { kernelId: OTHER_KERNEL } },
      { ...stage, verifier: { kernelId: "", operatorId: OTHER_OPERATOR } },
      { ...stage, verifier: OTHER_KERNEL },
    ]) {
      expect(checkPackageAgainstMap([{ ...entry, independence: [badStage] }], [mailPackage([await scan(OTHER_KERNEL)])])).toEqual([
        { nodeId: null, verdict: "invalid-input" },
        { nodeId: "node-mail", verdict: "unmapped-package" },
      ]);
    }
  });

  it("is met only by the labelled independence event from the separate verifier's kernel", async () => {
    const entry = mailEntry({ kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR });
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(OTHER_KERNEL)])]))
      .toEqual([{ nodeId: "node-mail", verdict: "met" }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(KERNEL)])]))
      .toEqual([{ nodeId: "node-mail", verdict: "missing-evidence", missing: ["courier_pickup_confirmed"] }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await event("courier_pickup_confirmed", { kernelId: OTHER_KERNEL })])]))
      .toEqual([{ nodeId: "node-mail", verdict: "missing-evidence", missing: ["courier_pickup_confirmed"] }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(OTHER_KERNEL), await scan(KERNEL)])]))
      .toEqual([{ nodeId: "node-mail", verdict: "met" }]);
  });

  it("allows the verifier kernel only for its own event type: anything else from it is substituted-device", async () => {
    const entry = mailEntry({ kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR });
    const completed = await event("execution_completed", { kernelId: OTHER_KERNEL });
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(OTHER_KERNEL), completed])]))
      .toEqual([{ nodeId: "node-mail", verdict: "substituted-device" }]);
    const mixed = await event("courier_pickup_confirmed", {
      kernelId: OTHER_KERNEL, payload: { provenance: "independent_carrier_scan", kernelId: KERNEL },
    });
    expect(checkPackageAgainstMap([entry], [mailPackage([mixed])])).toEqual([{ nodeId: "node-mail", verdict: "substituted-device" }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(OTHER_KERNEL)], { kernelId: OTHER_KERNEL })]))
      .toEqual([{ nodeId: "node-mail", verdict: "substituted-device" }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan("kernel-synthetic-3")])]))
      .toEqual([{ nodeId: "node-mail", verdict: "substituted-device" }]);
  });

  it.each([
    ["a null verifier", null],
    ["a verifier on the producer's kernel", { kernelId: KERNEL, operatorId: OTHER_OPERATOR }],
    ["a verifier run by the producer's operator", { kernelId: OTHER_KERNEL, operatorId: OPERATOR }],
  ])("reports an entry with %s as not-independent", async (_description, verifier) => {
    const entry = mailEntry(verifier);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(verifier?.kernelId ?? KERNEL)])]))
      .toEqual([{ nodeId: "node-mail", verdict: "not-independent" }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(KERNEL)])]))
      .toEqual([{ nodeId: "node-mail", verdict: "not-independent" }]);
  });

  it("reports an event from a kernel no verifier names as substituted-device, ahead of not-independent", async () => {
    expect(checkPackageAgainstMap([mailEntry(null)], [mailPackage([await scan(OTHER_KERNEL)])]))
      .toEqual([{ nodeId: "node-mail", verdict: "substituted-device" }]);
  });

  it("keeps no-evidence ahead of not-independent, and not-independent ahead of forbidden-evidence", async () => {
    const entry = { ...mailEntry(null), absentEventTypes: ["execution_failed"] };
    expect(checkPackageAgainstMap([entry], [mailPackage([])])).toEqual([{ nodeId: "node-mail", verdict: "no-evidence" }]);
    expect(checkPackageAgainstMap([entry], [mailPackage([await scan(KERNEL), await event("execution_failed")])]))
      .toEqual([{ nodeId: "node-mail", verdict: "not-independent" }]);
  });

  it("gives deep-equal, frozen verdicts for two calls with equal producer and verifier inputs", async () => {
    const entry = mailEntry({ kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR });
    const pkg = mailPackage([await scan(OTHER_KERNEL)]);
    const first = checkPackageAgainstMap([entry], [pkg]);
    const second = checkPackageAgainstMap([structuredClone(entry)], [structuredClone(pkg)]);
    expect(first).toEqual([{ nodeId: "node-mail", verdict: "met" }]);
    expect(second).toEqual(first);
    expect(isDeepFrozen(first)).toBe(true);
    expect(isDeepFrozen(second)).toBe(true);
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
      [[{ nodeId: 7 }], []], [[entry], [{ nodeId: "node-print", kernelId: KERNEL, evidenceFormat: 1, events: [{ type: 1 }] }]],
    ] as const) {
      expect(() => checkPackageAgainstMap(entries, packages)).not.toThrow();
      const verdicts = checkPackageAgainstMap(entries, packages);
      expect(verdicts.length).toBeGreaterThan(0);
      expect(verdicts.every((v) => v.verdict === "invalid-input")).toBe(true);
    }
  });
});

// The pinned resolver only returns registry programs, and every registry stage
// uses a known predicate and a vocabulary event type, so a synthetic stage
// cannot reach requirementMapEntry through it. These tests load a fresh copy
// of requirement-map.ts whose resolver import returns the real resolution with
// the program's stages replaced, so the stage walk itself is exercised.
describe("requirementMapEntry program stage walk", () => {
  async function mapWithStages(stages: unknown[], extra: Record<string, unknown> = {}) {
    vi.resetModules();
    vi.doMock("../evidence/pinned-definition.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../evidence/pinned-definition.js")>();
      return {
        ...actual,
        resolvePinnedDefinition: async (...args: Parameters<typeof actual.resolvePinnedDefinition>) => {
          const resolved = await actual.resolvePinnedDefinition(...args);
          return resolved.ok && resolved.program !== null
            ? { ...resolved, program: { ...resolved.program, stages } }
            : resolved;
        },
      };
    });
    try {
      const fresh = await import("../evidence/requirement-map.js");
      const document = csd();
      const pin = await pinFor(document);
      return await fresh.requirementMapEntry(stepFor(pin, extra), pin, document, NOW);
    } finally {
      vi.doUnmock("../evidence/pinned-definition.js");
      vi.resetModules();
    }
  }

  it("enforces event-present and event-absent stages, in program order", async () => {
    const result = await mapWithStages([
      { id: "done", predicate: "event-present", eventType: "execution_completed" },
      { id: "log", predicate: "event-present", eventType: "printer_log_captured" },
      { id: "no-fail", predicate: "event-absent", eventType: "execution_failed" },
      { id: "no-anomaly", predicate: "event-absent", eventType: "sensor_anomaly_detected" },
      { id: "auth", predicate: "not-simulated" },
    ]);
    expect(result).toMatchObject({
      ok: true,
      entry: {
        requiredEventTypes: [["execution_completed"], ["execution_started"], ["printer_log_captured"]],
        absentEventTypes: ["execution_failed", "sensor_anomaly_detected"],
        independence: [],
      },
    });
  });

  it.each([
    ["an unknown predicate", { id: "seq", predicate: "event-sequence", eventType: "execution_completed" }],
    ["an event-present stage with no event type", { id: "done", predicate: "event-present" }],
    ["an event-absent stage outside the vocabulary", { id: "no-x", predicate: "event-absent", eventType: "not_an_event" }],
    ["an independent stage outside the vocabulary", {
      id: "mail", predicate: "event-present-independent", eventType: "not_an_event", allowedProvenance: ["independent_carrier_scan"],
    }],
  ])("refuses %s as unsupported-tier", async (_description, stage) => {
    expect(await mapWithStages([{ id: "done", predicate: "event-present", eventType: "execution_completed" }, stage]))
      .toEqual({ ok: false, code: "unsupported-tier" });
  });

  const independentStages = [
    { id: "done", predicate: "event-present", eventType: "execution_completed" },
    {
      id: "mail", predicate: "event-present-independent", eventType: "courier_pickup_confirmed",
      allowedProvenance: ["independent_carrier_scan"],
    },
  ];

  it("copies a separate independentVerifier onto each independence item", async () => {
    const verifier = { kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR };
    const result = await mapWithStages(independentStages, { independentVerifier: verifier });
    expect(result).toMatchObject({
      ok: true,
      entry: {
        producer: { kernelId: KERNEL, operatorId: OPERATOR },
        independence: [{
          stageId: "mail", eventType: "courier_pickup_confirmed", allowedProvenance: ["independent_carrier_scan"], verifier,
        }],
      },
    });
    expect(isDeepFrozen(result)).toBe(true);
  });

  it.each([
    ["no independentVerifier", {}],
    ["a verifier on the producer's kernel", { independentVerifier: { kernelId: KERNEL, operatorId: OTHER_OPERATOR } }],
    ["a verifier run by the producer's operator", { independentVerifier: { kernelId: OTHER_KERNEL, operatorId: OPERATOR } }],
  ])("refuses an independence stage with %s as independence-not-separate", async (_description, extra) => {
    const code: RequirementMapFailureCode = "independence-not-separate";
    expect(await mapWithStages(independentStages, extra)).toEqual({ ok: false, code });
  });

  it("still refuses an unsupported stage as unsupported-tier before independence is judged", async () => {
    expect(await mapWithStages([...independentStages, { id: "seq", predicate: "event-sequence", eventType: "execution_completed" }]))
      .toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("still refuses the bundled print-and-mail tier-two pin, which has an independence stage", async () => {
    const document = csd(printAndMail);
    const pin = await pinFor(document, "tier2");
    const accepted = resolveAcceptedProgram("document-print-and-mail", "tier2");
    if (!accepted.ok || accepted.program === null) throw new Error("print-and-mail tier2 has a registry program");
    expect(accepted.program.stages.some((stage) => stage.predicate === "event-present-independent")).toBe(true);
    for (const extra of [{}, { independentVerifier: { kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR } }]) {
      const result = await requirementMapEntry(stepFor(pin, extra), pin, document, NOW);
      expect(result.ok).toBe(false);
    }
  });
});

describe("checkPackageAgainstMap measurement profile and deadline", () => {
  const met = [{ nodeId: "node-print", verdict: "met" }];
  const invalid = [{ nodeId: "node-print", verdict: "invalid-input" }];

  it("has the deadline the fixtures assume", () => {
    expect(new Date(1_900_000_000 * 1000).toISOString()).toBe(DEADLINE_ISO);
  });

  it("is met only by a package carrying the entry's profile digest", async () => {
    const entry = await profiledTier1Entry();
    expect(entry.measurementProfileDigest).toBe(PROFILE);
    expect(checkPackageAgainstMap([entry], [await completePackage({ measurementProfileDigest: PROFILE })])).toEqual(met);
    expect(checkPackageAgainstMap([entry], [await completePackage({ measurementProfileDigest: OTHER_PROFILE })]))
      .toEqual([{ nodeId: "node-print", verdict: "measurement-mismatch" }]);
    expect(checkPackageAgainstMap([entry], [await completePackage()]))
      .toEqual([{ nodeId: "node-print", verdict: "measurement-mismatch" }]);
    expect(checkPackageAgainstMap([entry], [await completePackage({ measurementProfileDigest: null })]))
      .toEqual([{ nodeId: "node-print", verdict: "measurement-mismatch" }]);
    expect(checkPackageAgainstMap([entry], [await completePackage({ measurementProfileDigest: "0xABC" })])).toEqual(invalid);
  });

  it("ignores the package's digest when the entry's is null", async () => {
    const entry = await printLegTier1Entry();
    expect(entry.measurementProfileDigest).toBeNull();
    expect(checkPackageAgainstMap([entry], [await completePackage({ measurementProfileDigest: OTHER_PROFILE })])).toEqual(met);
  });

  it("is met just before the deadline and late-evidence at it", async () => {
    const entry = await printLegTier1Entry();
    expect(entry.deadline).toBe("1900000000");
    const onTime = await completePackage({
      events: [await event("execution_started"), await event("execution_completed", { timestamp: JUST_BEFORE_DEADLINE })],
    });
    const atDeadline = await completePackage({
      events: [await event("execution_started"), await event("execution_completed", { timestamp: DEADLINE_ISO })],
    });
    expect(checkPackageAgainstMap([entry], [onTime])).toEqual(met);
    expect(checkPackageAgainstMap([entry], [atDeadline])).toEqual([{ nodeId: "node-print", verdict: "late-evidence" }]);
  });

  it("reports one late event among on-time events as late-evidence", async () => {
    const entry = await printLegTier1Entry();
    const pkg = await completePackage({
      events: [
        await event("execution_started"),
        await event("execution_completed"),
        await event("printer_log_captured", { timestamp: "2031-01-01T00:00:00Z" }),
      ],
    });
    expect(checkPackageAgainstMap([entry], [pkg])).toEqual([{ nodeId: "node-print", verdict: "late-evidence" }]);
  });

  it("keeps simulated ahead of late-evidence", async () => {
    const entry = await printLegTier1Entry();
    const pkg = await completePackage({
      events: [await event("execution_started", { simulated: true, timestamp: DEADLINE_ISO }), await event("execution_completed")],
    });
    expect(checkPackageAgainstMap([entry], [pkg])).toEqual([{ nodeId: "node-print", verdict: "simulated" }]);
  });

  it("keeps label-mismatch ahead of measurement-mismatch, and measurement-mismatch ahead of simulated", async () => {
    const entry = await profiledTier1Entry();
    const both = await completePackage({ labelHash: `0x${"9".repeat(64)}`, measurementProfileDigest: OTHER_PROFILE });
    expect(checkPackageAgainstMap([entry], [both])).toEqual([{ nodeId: "node-print", verdict: "label-mismatch" }]);
    const simulated = await completePackage({
      measurementProfileDigest: OTHER_PROFILE,
      events: [await event("execution_started", { simulated: true }), await event("execution_completed")],
    });
    expect(checkPackageAgainstMap([entry], [simulated])).toEqual([{ nodeId: "node-print", verdict: "measurement-mismatch" }]);
  });

  it.each([
    ["an offset timestamp", "2026-12-01T00:00:00+01:00"],
    ["a date that does not exist", "2026-02-30T00:00:00Z"],
    ["a space-separated timestamp", "2026-12-01 00:00:00Z"],
    ["a numeric timestamp", 1_764_547_200],
    ["a missing timestamp", undefined],
  ])("refuses an event with %s as invalid-input", async (_description, timestamp) => {
    const entry = await printLegTier1Entry();
    const bad: Record<string, unknown> = { ...(await event("execution_completed")), timestamp };
    if (timestamp === undefined) delete bad.timestamp;
    const pkg = await completePackage({ events: [await event("execution_started"), bad] });
    expect(checkPackageAgainstMap([entry], [pkg])).toEqual(invalid);
  });

  it("refuses an entry without a canonical string deadline or an own measurementProfileDigest as invalid-input", async () => {
    const entry = await printLegTier1Entry();
    const { deadline: _deadline, ...withoutDeadline } = entry;
    const { measurementProfileDigest: _digest, ...withoutDigest } = entry;
    for (const bad of [
      withoutDeadline,
      { ...entry, deadline: "01900000000" },
      { ...entry, deadline: 1_900_000_000 },
      withoutDigest,
    ]) {
      expect(checkPackageAgainstMap([bad], [await completePackage()])).toEqual([
        { nodeId: null, verdict: "invalid-input" },
        { nodeId: "node-print", verdict: "unmapped-package" },
      ]);
    }
  });

  it("gives deeply equal, frozen results for equal inputs", async () => {
    const entry = await profiledTier1Entry();
    const late = await completePackage({
      measurementProfileDigest: PROFILE,
      events: [await event("execution_started"), await event("execution_completed", { timestamp: DEADLINE_ISO })],
    });
    const first = checkPackageAgainstMap([entry], [late]);
    const second = checkPackageAgainstMap([structuredClone(entry)], [structuredClone(late)]);
    expect(first).toEqual([{ nodeId: "node-print", verdict: "late-evidence" }]);
    expect(second).toEqual(first);
    expect(isDeepFrozen(first)).toBe(true);
    expect(isDeepFrozen(second)).toBe(true);
  });
});

describe("evidence format 1", () => {
  const unsupported = [{ nodeId: "node-print", verdict: "unsupported-format" }];

  it("is exported as 1 through the evidence entry point", () => {
    expect(evidence.EVIDENCE_FORMAT_V1).toBe(1);
    expect(EVIDENCE_FORMAT_V1).toBe(1);
  });

  it("records evidenceFormat 1 in the print-leg tier-one entry, ignoring a step's own evidenceFormat", async () => {
    expect((await printLegTier1Entry()).evidenceFormat).toBe(1);
    const document = csd();
    const pin = await pinFor(document);
    const result = await requirementMapEntry(
      stepFor(pin, { evidenceFormat: 2, inputs: { labelHash: LABEL } }), pin, document, NOW,
    );
    expect(result).toMatchObject({ ok: true, entry: { evidenceFormat: 1 } });
    expect(isDeepFrozen(result)).toBe(true);
  });

  it("is met by the valid print package declaring evidenceFormat 1", async () => {
    const pkg = await completePackage();
    expect(pkg.evidenceFormat).toBe(1);
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [pkg])).toEqual([{ nodeId: "node-print", verdict: "met" }]);
  });

  it.each([
    ["2", 2],
    ["0", 0],
    ["the string '1'", "1"],
    ["null", null],
    ["1.5", 1.5],
    ["an absent member", undefined],
  ])("reports a package with evidenceFormat %s as unsupported-format", async (_description, evidenceFormat) => {
    const entry = await printLegTier1Entry();
    const pkg: Record<string, unknown> = await completePackage({ evidenceFormat });
    if (evidenceFormat === undefined) delete pkg.evidenceFormat;
    expect(Object.hasOwn(pkg, "evidenceFormat")).toBe(evidenceFormat !== undefined);
    expect(checkPackageAgainstMap([entry], [pkg])).toEqual(unsupported);
  });

  it("reports format 2 on another kernel as unsupported-format, not substituted-device", async () => {
    const pkg = await completePackage({ evidenceFormat: 2, kernelId: OTHER_KERNEL, operatorId: OTHER_OPERATOR });
    expect(checkPackageAgainstMap([await printLegTier1Entry()], [pkg])).toEqual(unsupported);
  });

  it("keeps missing-step and unmapped-package ahead of unsupported-format in the same call", async () => {
    const entry = await printLegTier1Entry();
    const other = { ...entry, nodeId: "node-second" };
    const formatTwo = await completePackage({ evidenceFormat: 2 });
    expect(checkPackageAgainstMap([other, entry], [formatTwo])).toEqual([
      { nodeId: "node-second", verdict: "missing-step" },
      { nodeId: "node-print", verdict: "unsupported-format" },
    ]);
    expect(checkPackageAgainstMap([other, entry], [formatTwo, await completePackage({ nodeId: "node-unknown", evidenceFormat: 2 })])).toEqual([
      { nodeId: "node-second", verdict: "missing-step" },
      { nodeId: "node-print", verdict: "unmapped-package" },
      { nodeId: "node-unknown", verdict: "unmapped-package" },
    ]);
  });

  it.each([
    ["absent", undefined],
    ["the string '1'", "1"],
    ["2", 2],
  ])("refuses an entry whose evidenceFormat is %s as invalid-input", async (_description, evidenceFormat) => {
    const entry: Record<string, unknown> = { ...(await printLegTier1Entry()), evidenceFormat };
    if (evidenceFormat === undefined) delete entry.evidenceFormat;
    expect(checkPackageAgainstMap([entry], [await completePackage()])).toEqual([
      { nodeId: null, verdict: "invalid-input" },
      { nodeId: "node-print", verdict: "unmapped-package" },
    ]);
  });

  it("refuses an entry whose evidenceFormat is 1n as invalid-input: the entry list cannot be read", async () => {
    const entry = { ...(await printLegTier1Entry()), evidenceFormat: 1n };
    expect(checkPackageAgainstMap([entry], [await completePackage()])).toEqual([{ nodeId: null, verdict: "invalid-input" }]);
  });

  it("gives equal results for two calls with the same format-2 package and leaves the input unchanged", async () => {
    const entry = await printLegTier1Entry();
    const pkg = await completePackage({ evidenceFormat: 2 });
    const before = structuredClone(pkg);
    const first = checkPackageAgainstMap([entry], [pkg]);
    const second = checkPackageAgainstMap([entry], [pkg]);
    expect(first).toEqual(unsupported);
    expect(second).toEqual(first);
    expect(pkg).toEqual(before);
    expect(pkg.evidenceFormat).toBe(2);
    expect(isDeepFrozen(first)).toBe(true);
  });
});
