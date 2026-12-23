import { describe, expect, it, vi } from "vitest";

import printAndMail from "../csds/document-print-and-mail.csd.json" with { type: "json" };
import printLeg from "../csds/document-print-leg.csd.json" with { type: "json" };
import { computeContractDigest } from "../csd/capability-contract-identity.js";
import { CsdSchema, type CSD } from "../csd/schema.js";
import * as committedPrograms from "../evidence/committed-program.js";
import { requiredRegistryPins, resolveAcceptedProgram } from "../evidence/committed-program.js";
import * as evidence from "../evidence/index.js";
import { resolvePinnedDefinition } from "../evidence/pinned-definition.js";
import { compileTierLadder, PINNED_TIER_LADDER_DIGESTS } from "../evidence/tier-ladder.js";

const NOW = 2_000;
const OTHER_PROGRAM_HASH = `0x${"a".repeat(64)}`;
const csd = (document = printLeg): CSD => CsdSchema.parse(structuredClone(document));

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

type Pin = Awaited<ReturnType<typeof pinFor>>;
const changedDigit = (digest: string) => digest.slice(0, -1) + (digest.endsWith("a") ? "b" : "a");

/** Track original descriptor reads while making every ordinary property read fail. */
function trackedData<T extends object>(input: T) {
  const reads = new Map<string, number>();
  const expected = new Map<string, number>();
  const proxies = new WeakMap<object, object>();
  function track(value: unknown, path: string): unknown {
    if (value === null || typeof value !== "object") return value;
    const existing = proxies.get(value);
    if (existing) return existing;
    for (const key of Reflect.ownKeys(value)) {
      const name = `${path}.${String(key)}`;
      expected.set(name, 1);
      track(Object.getOwnPropertyDescriptor(value, key)!.value, name);
    }
    const proxy = new Proxy(value, {
      get() { throw new Error("caller property reads must use own data descriptors"); },
      getOwnPropertyDescriptor(target, key) {
        const name = `${path}.${String(key)}`;
        reads.set(name, (reads.get(name) ?? 0) + 1);
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (!descriptor) return undefined;
        return { ...descriptor, value: track(descriptor.value, name) };
      },
    });
    proxies.set(value, proxy);
    return proxy;
  }
  return { value: track(input, "input") as T, reads, expected };
}

describe("pinned definition resolution", () => {
  it("resolves the exact print leg at tier one with its registry program and pins", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const accepted = resolveAcceptedProgram("document-print-leg", "tier1");
    const registryPins = requiredRegistryPins(document.evidence!, 1);
    expect(accepted.ok).toBe(true);
    expect(registryPins.ok).toBe(true);
    if (!accepted.ok || !registryPins.ok) throw new Error("bundled print leg must have its published program and pins");
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({
      ok: true,
      csdUrl: pin.csdUrl,
      csdVersion: pin.csdVersion,
      contractDigest: pin.contractDigest,
      ladderDigest: pin.ladderDigest,
      tier: 1,
      ladder: await compileTierLadder(document),
      program: accepted.program,
      programHash: accepted.programHash,
      registryPins: registryPins.pins,
    });
  });

  it("resolves print and mail at tier zero with no program and its registry pins", async () => {
    const document = csd(printAndMail);
    const pin = await pinFor(document, "tier0");
    const registryPins = requiredRegistryPins(document.evidence!, 0);
    expect(registryPins.ok).toBe(true);
    if (!registryPins.ok) throw new Error("bundled tier zero must name its registries");
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({
      ok: true,
      csdUrl: pin.csdUrl,
      csdVersion: pin.csdVersion,
      contractDigest: pin.contractDigest,
      ladderDigest: pin.ladderDigest,
      tier: 0,
      ladder: await compileTierLadder(document),
      program: null,
      programHash: null,
      registryPins: registryPins.pins,
    });
  });

  it("checks and returns registry pins even at tier zero", async () => {
    const document = csd(printAndMail);
    const pin = await pinFor(document, "tier0");
    const pins = [{ primitiveId: "ident.registered_key", registryId: "pcc.registry.tier-zero" }];
    const registryCheck = vi.spyOn(committedPrograms, "requiredRegistryPins")
      .mockReturnValueOnce({ ok: true, pins })
      .mockReturnValueOnce({ ok: false, reasons: ["the tier-zero primitive names no registry"] });
    try {
      expect(await resolvePinnedDefinition(pin, document, NOW)).toMatchObject({ ok: true, registryPins: pins });
      expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "evidence-requirements-changed" });
      expect(registryCheck).toHaveBeenNthCalledWith(1, document.evidence, 0);
      expect(registryCheck).toHaveBeenNthCalledWith(2, document.evidence, 0);
    } finally {
      registryCheck.mockRestore();
    }
  });

  it("resolves without invoking the funding authorization gate", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const fundingGate = vi.spyOn(committedPrograms, "assertAcceptedProgramForTier").mockImplementation(() => {
      throw new Error("definition resolution cannot authorize funding");
    });
    try {
      expect(await resolvePinnedDefinition(pin, document, NOW)).toMatchObject({ ok: true });
      expect(fundingGate).not.toHaveBeenCalled();
    } finally {
      fundingGate.mockRestore();
    }
  });

  it("exports the resolver through the evidence entry point", () => {
    expect(evidence.resolvePinnedDefinition).toBe(resolvePinnedDefinition);
  });

  it("accepts uppercase hex payload digits while returning the canonical hashes", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const expected = await resolvePinnedDefinition(pin, document, NOW);
    const uppercase = (hash: string) => hash.replace(/[a-f]/g, (hex) => hex.toUpperCase());
    expect(await resolvePinnedDefinition({
      ...pin,
      contractDigest: `sha256:${uppercase(pin.contractDigest.slice(7))}`,
      programHash: `0x${uppercase(pin.programHash!.slice(2))}`,
    }, document, NOW)).toEqual(expected);
  });
});

describe("pinned definition input boundary", () => {
  it.each([
    ["an extra key", (pin: Pin) => ({ ...pin, extra: true })],
    ["an extra undefined key", (pin: Pin) => ({ ...pin, extra: undefined })],
    ["a missing key", ({ csdVersion: _version, ...pin }: Pin) => pin],
    ["an inherited field", ({ csdUrl, ...pin }: Pin) => Object.assign(Object.create({ csdUrl }), pin)],
    ["a substituted prototype", (pin: Pin) => Object.assign(Object.create({ unrelated: true }), pin)],
    ["a non-enumerable field", (pin: Pin) => Object.defineProperty(pin, "csdVersion", { enumerable: false })],
    ["a symbol field", (pin: Pin) => ({ ...pin, [Symbol("extra")]: true })],
    ["an uppercase ladder prefix", (pin: Pin) => ({ ...pin, ladderDigest: pin.ladderDigest.replace("0x", "0X") })],
    ["an uppercase program prefix", (pin: Pin) => ({ ...pin, programHash: pin.programHash!.replace("0x", "0X") })],
    ["uppercase ladder digits", (pin: Pin) => ({ ...pin, ladderDigest: pin.ladderDigest.replace(/[a-f]/g, (hex) => hex.toUpperCase()) })],
    ["a noncanonical tier key", (pin: Pin) => ({ ...pin, tierKey: "tier01" })],
    ["a noninteger lower boundary", (pin: Pin) => ({ ...pin, notBefore: NOW - 0.5 })],
    ["an unsafe upper boundary", (pin: Pin) => ({ ...pin, notAfter: Number.MAX_SAFE_INTEGER + 1 })],
    ["an empty validity window", (pin: Pin) => ({ ...pin, notAfter: pin.notBefore })],
    ["a reversed validity window", (pin: Pin) => ({ ...pin, notAfter: pin.notBefore - 1 })],
    ["a null nonzero-tier program hash", (pin: Pin) => ({ ...pin, programHash: null })],
    ["a malformed contract digest", (pin: Pin) => ({ ...pin, contractDigest: "sha256:abcd" })],
    ["a null pin", () => null],
    ["an array pin", (pin: Pin) => [pin]],
  ])("refuses %s", async (_description, malformed) => {
    const document = csd();
    expect(await resolvePinnedDefinition(malformed(await pinFor(document)), document, NOW)).toEqual({ ok: false, code: "invalid-pin" });
  });

  it("refuses an accessor without running it", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const getter = vi.fn(() => pin.csdUrl);
    Object.defineProperty(pin, "csdUrl", { enumerable: true, get: getter });
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "invalid-pin" });
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([0.5, NaN, Infinity, "2000", null, Number.MAX_SAFE_INTEGER + 1])("refuses invalid current time %s", async (now) => {
    const document = csd();
    expect(await resolvePinnedDefinition(await pinFor(document), document, now)).toEqual({ ok: false, code: "invalid-input" });
  });

  it.each([
    ["a missing document", () => undefined],
    ["a nonobject document", () => "document"],
    ["a document with missing required fields", () => ({ url: printLeg.url })],
    ["a document with an inherited field", () => Object.assign(Object.create({ url: printLeg.url }), { version: printLeg.version })],
    ["a document with a throwing reflection trap", () => new Proxy({}, { ownKeys() { throw new Error("unreadable document"); } })],
  ])("refuses %s without throwing", async (_description, malformed) => {
    const document = csd();
    await expect(resolvePinnedDefinition(await pinFor(document), malformed(), NOW)).resolves.toEqual({ ok: false, code: "invalid-input" });
  });

  it("refuses a document accessor without running it", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const getter = vi.fn(() => "changed description");
    Object.defineProperty(document, "description", { enumerable: true, get: getter });
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "invalid-input" });
    expect(getter).not.toHaveBeenCalled();
  });

  it("refuses a pin with a throwing reflection trap without throwing", async () => {
    const document = csd();
    const pin = new Proxy(await pinFor(document), { ownKeys() { throw new Error("unreadable pin"); } });
    await expect(resolvePinnedDefinition(pin, document, NOW)).resolves.toEqual({ ok: false, code: "invalid-pin" });
  });

  it("reads each caller field once by descriptor before yielding", async () => {
    const document = csd();
    const pin = trackedData(await pinFor(document));
    const callerDocument = trackedData(document);
    const pending = resolvePinnedDefinition(pin.value, callerDocument.value, NOW);
    expect(pin.reads).toEqual(pin.expected);
    expect(callerDocument.reads).toEqual(callerDocument.expected);
    expect(await pending).toMatchObject({ ok: true });
    expect(pin.reads).toEqual(pin.expected);
    expect(callerDocument.reads).toEqual(callerDocument.expected);
  });

  it("reads a shared nested caller object once while preserving the committed document", async () => {
    const document = csd(printAndMail);
    const sharedParams = document.evidence!.tier1!.primitives![0]!.params;
    document.evidence!.tier2!.primitives![0]!.params = sharedParams;
    document.evidence!.tier3!.primitives![0]!.params = sharedParams;
    const pin = await pinFor(document, "tier2");
    const callerDocument = trackedData(document);
    const pending = resolvePinnedDefinition(pin, callerDocument.value, NOW);
    expect(callerDocument.reads).toEqual(callerDocument.expected);
    expect(await pending).toMatchObject({ ok: true });
    expect(callerDocument.reads).toEqual(callerDocument.expected);
  });

  it("uses the original snapshot when the caller mutates the document and pin after the call starts", async () => {
    const document = csd();
    const pin = await pinFor(document);
    const expected = await resolvePinnedDefinition(pin, document, NOW);
    const pending = resolvePinnedDefinition(pin, document, NOW);
    document.version = "2.0.0";
    document.description = "changed while resolving";
    document.evidence!.tier1!.primitives!.splice(0, 1);
    pin.contractDigest = `sha256:${"b".repeat(64)}`;
    pin.csdVersion = "9.0.0";
    expect(await pending).toEqual(expected);
  });
});

describe("pinned definition refusal order", () => {
  it.each([
    ["the unversioned placeholder", (pin: Pin) => ({ ...pin, csdVersion: "0.0.0" })],
    ["a zero contract digest", (pin: Pin) => ({ ...pin, contractDigest: `sha256:${"0".repeat(64)}` })],
    ["a zero ladder digest", (pin: Pin) => ({ ...pin, ladderDigest: `0x${"0".repeat(64)}` })],
    ["a zero program hash", (pin: Pin) => ({ ...pin, programHash: `0x${"0".repeat(64)}` })],
    ["a TODO version", (pin: Pin) => ({ ...pin, csdVersion: "TODO" })],
    ["a placeholder field", (pin: Pin) => ({ ...pin, csdUrl: "PlAcEhOlDeR" })],
    ["a placeholder capability name", (pin: Pin) => ({ ...pin, csdUrl: "pcc://capabilities/ChAnGeMe/v1" })],
    ["a pending capability name", (pin: Pin) => ({ ...pin, csdUrl: "pcc://capabilities/TbD/v1" })],
  ])("refuses %s as a placeholder", async (_description, placeholder) => {
    const document = csd();
    expect(await resolvePinnedDefinition(placeholder(await pinFor(document)), document, NOW)).toEqual({ ok: false, code: "placeholder-pin" });
  });

  it.each(["autodock", "photodocument"])("does not treat the name %s as a placeholder substring", async (name) => {
    const document = csd();
    const pin = { ...await pinFor(document), csdUrl: `pcc://capabilities/${name}/v1` };
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "unsupported-definition" });
  });

  it("refuses a current time before the lower boundary", async () => {
    const document = csd();
    const pin = await pinFor(document);
    expect(await resolvePinnedDefinition(pin, document, pin.notBefore - 1)).toEqual({ ok: false, code: "not-yet-valid" });
  });

  it("expires exactly at the upper boundary", async () => {
    const document = csd();
    const pin = await pinFor(document);
    expect(await resolvePinnedDefinition(pin, document, pin.notAfter)).toEqual({ ok: false, code: "expired" });
  });

  it("resolves at the lower boundary and the last second before expiry", async () => {
    const document = csd();
    const pin = await pinFor(document);
    expect(await resolvePinnedDefinition(pin, document, pin.notBefore)).toMatchObject({ ok: true });
    expect(await resolvePinnedDefinition(pin, document, pin.notAfter - 1)).toMatchObject({ ok: true });
  });

  it.each([
    ["an unknown capability URL", (pin: Pin) => ({ ...pin, csdUrl: "pcc://capabilities/unknown/v1" })],
    ["an inherited object key as a URL", (pin: Pin) => ({ ...pin, csdUrl: "toString" })],
    ["a changed ladder pin", (pin: Pin) => ({ ...pin, ladderDigest: changedDigit(pin.ladderDigest) })],
  ])("refuses %s as an unsupported definition", async (_description, unsupported) => {
    const document = csd();
    expect(await resolvePinnedDefinition(unsupported(await pinFor(document)), document, NOW)).toEqual({ ok: false, code: "unsupported-definition" });
  });

  it("refuses print and mail at tier one because no registry program exists", async () => {
    const document = csd(printAndMail);
    expect(await resolvePinnedDefinition(await pinFor(document), document, NOW)).toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("refuses a tier beyond the compiled ladder", async () => {
    const document = csd();
    expect(await resolvePinnedDefinition(await pinFor(document, "tier2"), document, NOW)).toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("refuses a registered tier beyond the caller's compiled ladder", async () => {
    const document = csd();
    const pin = await pinFor(document);
    delete document.evidence!.tier1;
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("refuses a program hash at tier zero as an invalid pin", async () => {
    const document = csd(printAndMail);
    const pin = { ...await pinFor(document, "tier0"), programHash: OTHER_PROGRAM_HASH };
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "invalid-pin" });
  });

  it("refuses another valid program hash at tier one", async () => {
    const document = csd();
    const pin = { ...await pinFor(document), programHash: OTHER_PROGRAM_HASH };
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "program-mismatch" });
  });

  it.each([
    ["another document version", (document: CSD) => { document.version = "2.0.0"; }],
    ["another document URL", (document: CSD) => { document.url = printAndMail.url; }],
  ])("refuses %s as not pinned", async (_description, mutate) => {
    const document = csd();
    const pin = await pinFor(document);
    mutate(document);
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "definition-not-pinned" });
  });

  it("refuses a retired document", async () => {
    const document = csd();
    const pin = await pinFor(document);
    document.status = "retired";
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "definition-retired" });
  });

  it.each([
    ["a removed tier primitive", (document: CSD) => { document.evidence!.tier1!.primitives!.splice(0, 1); }],
    ["a loosened tier primitive", (document: CSD) => { document.evidence!.tier1!.primitives![0]!.params = { capability: "document-printing", role: "supporting" }; }],
    ["a tier requirement that cannot compile", (document: CSD) => { document.evidence!.tier1!.required = ["execution_started"]; }],
  ])("refuses %s as changed evidence requirements", async (_description, mutate) => {
    const document = csd();
    const pin = await pinFor(document);
    mutate(document);
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "evidence-requirements-changed" });
  });

  it("classifies only a description change as a changed definition", async () => {
    const document = csd();
    const pin = await pinFor(document);
    document.description += " A changed description.";
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "definition-changed" });
  });

  it("refuses changed evidence even when the caller repins its contract digest", async () => {
    const document = csd();
    const pin = await pinFor(document);
    document.evidence!.tier1!.primitives!.splice(0, 1);
    pin.contractDigest = await computeContractDigest(document);
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "evidence-requirements-changed" });
  });

  it("classifies a mistyped contract digest for the exact bundled document as an inconsistent pin", async () => {
    const document = csd();
    const pin = await pinFor(document);
    expect(await resolvePinnedDefinition({ ...pin, contractDigest: changedDigit(pin.contractDigest) }, document, NOW)).toEqual({ ok: false, code: "pin-inconsistent" });
  });

  it("checks malformed input before placeholders, placeholders before time, and time before registry lookup", async () => {
    const document = csd();
    const pin = await pinFor(document);
    expect(await resolvePinnedDefinition({ ...pin, csdVersion: "TODO", extra: true }, document, pin.notAfter)).toEqual({ ok: false, code: "invalid-pin" });
    expect(await resolvePinnedDefinition({ ...pin, csdVersion: "TODO" }, document, pin.notAfter)).toEqual({ ok: false, code: "placeholder-pin" });
    expect(await resolvePinnedDefinition({ ...pin, csdUrl: "pcc://capabilities/unknown/v1" }, document, pin.notAfter)).toEqual({ ok: false, code: "expired" });
  });

  it("checks registry and program identity before document lifecycle", async () => {
    const document = csd();
    const pin = await pinFor(document);
    document.status = "retired";
    expect(await resolvePinnedDefinition({ ...pin, ladderDigest: changedDigit(pin.ladderDigest) }, document, NOW)).toEqual({ ok: false, code: "unsupported-definition" });
    expect(await resolvePinnedDefinition({ ...pin, programHash: OTHER_PROGRAM_HASH }, document, NOW)).toEqual({ ok: false, code: "program-mismatch" });
    document.version = "2.0.0";
    expect(await resolvePinnedDefinition(pin, document, NOW)).toEqual({ ok: false, code: "definition-not-pinned" });
  });
});
