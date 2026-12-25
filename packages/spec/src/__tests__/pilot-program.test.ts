import { generateKeyPairSync, sign } from "node:crypto";

import { beforeAll, describe, expect, it } from "vitest";

import { computeContractDigest } from "../csd/capability-contract-identity.js";
import { loadBuiltinCsds } from "../csd/registry.js";
import type { CSD } from "../csd/schema.js";
import { DOCUMENT_PRINT_LEG_PROGRAM_HASH } from "../evidence/committed-program.js";
import {
  resolvePilotProgram,
  tierZeroBuyerApprovalPreimage,
  verifyTierZeroBuyerApproval,
  type PilotProgramPin,
} from "../evidence/pilot-program.js";
import { signingPreimage } from "../evidence/signing-preimage.js";
import { PINNED_TIER_LADDER_DIGESTS } from "../evidence/tier-ladder.js";

const PILOT_URL = "pcc://capabilities/document-print-leg/v1";
const PROGRAM_HASH = DOCUMENT_PRINT_LEG_PROGRAM_HASH;
const OTHER_HASH = `0x${"a".repeat(64)}` as const;
const ZERO_HASH = `0x${"0".repeat(64)}` as const;
const ZERO_DIGEST = `sha256:${"0".repeat(64)}` as const;
const definition = loadBuiltinCsds().resolve(PILOT_URL);
const copyDefinition = (): CSD => structuredClone(definition);
let pin: PilotProgramPin;

beforeAll(async () => {
  pin = {
    csdUrl: PILOT_URL,
    csdVersion: "1.0.0",
    contractDigest: await computeContractDigest(definition),
    ladderDigest: PINNED_TIER_LADDER_DIGESTS[PILOT_URL]!,
    tierKey: "tier1",
    programHash: PROGRAM_HASH,
    notBefore: 1000,
    notAfter: 2000,
  };
});

const request = (overrides: Record<string, unknown> = {}) => ({
  csd: copyDefinition(),
  tierKey: "tier1",
  committedProgramHash: PROGRAM_HASH,
  nowSeconds: 1500,
  ...overrides,
});

describe("pilot program resolver", () => {
  it("R1 resolves the exact pilot definition and tier1 program", async () => {
    expect(await resolvePilotProgram(pin, request())).toEqual({
      ok: true,
      tier: 1,
      determination: "committed-program",
      programHash: PROGRAM_HASH,
      ladderDigest: pin.ladderDigest,
      contractDigest: pin.contractDigest,
      registryPins: [],
    });
  });

  it("R2 resolves tier0 to buyer approval with no committed program", async () => {
    expect(await resolvePilotProgram(pin, request({ tierKey: "tier0", committedProgramHash: null }))).toEqual({
      ok: true,
      tier: 0,
      determination: "buyer-approval",
      programHash: null,
    });
  });

  it.each([
    "csdUrl", "csdVersion", "contractDigest", "ladderDigest", "tierKey", "programHash", "notBefore", "notAfter",
  ] as const)("R3 refuses a pin missing %s", async (key) => {
    const incomplete: Partial<PilotProgramPin> = { ...pin };
    delete incomplete[key];
    expect(await resolvePilotProgram(incomplete, request())).toEqual({ ok: false, code: "invalid-pin" });
  });

  it("R3 refuses an extra pin key", async () => {
    expect(await resolvePilotProgram({ ...pin, extra: true }, request())).toEqual({ ok: false, code: "invalid-pin" });
  });

  it.each([
    ["malformed contract digest", { contractDigest: "0x1234" }],
    ["malformed ladder digest", { ladderDigest: "sha256:1234" }],
    ["malformed program hash", { programHash: "program" }],
    ["non-semver version", { csdVersion: "v1" }],
    ["tier zero pin", { tierKey: "tier0" }],
    ["fractional start", { notBefore: 1000.5 }],
    ["unsafe end", { notAfter: Number.MAX_SAFE_INTEGER + 1 }],
    ["empty validity interval", { notAfter: 1000 }],
  ])("refuses a pin with %s", async (_label, overrides) => {
    expect(await resolvePilotProgram({ ...pin, ...overrides }, request())).toEqual({ ok: false, code: "invalid-pin" });
  });

  it.each([
    ["zero contract digest", { contractDigest: ZERO_DIGEST }],
    ["zero ladder digest", { ladderDigest: ZERO_HASH }],
    ["zero program hash", { programHash: ZERO_HASH }],
    ["placeholder version", { csdVersion: "0.0.0" }],
    ["TODO URL", { csdUrl: "pcc://capabilities/TODO/v1" }],
  ])("R4 refuses a %s", async (_label, overrides) => {
    expect(await resolvePilotProgram({ ...pin, ...overrides }, request())).toEqual({ ok: false, code: "placeholder-pin" });
  });

  it.each([
    [999, "pin-not-yet-valid"],
    [2000, "pin-expired"],
  ])("R5 refuses time %s as %s", async (nowSeconds, code) => {
    expect(await resolvePilotProgram(pin, request({ nowSeconds }))).toEqual({ ok: false, code });
  });

  it("R6 refuses an unknown ladder pin", async () => {
    expect(await resolvePilotProgram({ ...pin, ladderDigest: OTHER_HASH }, request())).toEqual({
      ok: false, code: "pin-ladder-unknown",
    });
  });

  it("R6 refuses a pinned tier without an accepted program", async () => {
    expect(await resolvePilotProgram({ ...pin, tierKey: "tier2" }, request())).toEqual({
      ok: false, code: "pin-program-unknown",
    });
  });

  it.each([
    ["URL", { url: "pcc://capabilities/another-print-leg/v1" }],
    ["version", { version: "1.0.1" }],
  ])("R7 refuses a definition with a different %s", async (_label, overrides) => {
    expect(await resolvePilotProgram(pin, request({ csd: { ...copyDefinition(), ...overrides } }))).toEqual({
      ok: false, code: "definition-not-pinned",
    });
  });

  it("R7 refuses a resolved profile whose base is the pilot", async () => {
    const registry = loadBuiltinCsds();
    const profile = {
      ...copyDefinition(),
      url: "pcc://capabilities/pilot-print-profile/v1",
      kind: "profile" as const,
      baseDefinition: PILOT_URL,
    };
    registry.register(profile);
    expect(await resolvePilotProgram(pin, request({ csd: registry.resolve(profile.url) }))).toEqual({
      ok: false, code: "definition-not-pinned",
    });
  });

  it("R7 refuses a retired definition before digest comparison", async () => {
    expect(await resolvePilotProgram(pin, request({ csd: { ...copyDefinition(), status: "retired" } }))).toEqual({
      ok: false, code: "definition-retired",
    });
  });

  it("R8 refuses widened tier evidence", async () => {
    const csd = copyDefinition();
    csd.evidence!.tier1!.required = csd.evidence!.tier1!.required.filter((event) => event !== "execution_completed");
    expect(await resolvePilotProgram(pin, request({ csd }))).toEqual({ ok: false, code: "evidence-requirements-changed" });
  });

  it("R8 distinguishes a description-only definition change", async () => {
    const csd = copyDefinition();
    csd.description += " Updated description.";
    expect(await resolvePilotProgram(pin, request({ csd }))).toEqual({ ok: false, code: "definition-changed" });
  });

  it.each(["tier2", "tier3"])("R9 refuses unsupported %s", async (tierKey) => {
    expect(await resolvePilotProgram(pin, request({ tierKey }))).toEqual({ ok: false, code: "unsupported-tier" });
  });

  it("R9 refuses a committed program at tier zero", async () => {
    expect(await resolvePilotProgram(pin, request({ tierKey: "tier0" }))).toEqual({ ok: false, code: "program-on-tier-zero" });
  });

  it("R9 refuses a placeholder committed program", async () => {
    expect(await resolvePilotProgram(pin, request({ committedProgramHash: ZERO_HASH }))).toEqual({
      ok: false, code: "placeholder-program",
    });
  });

  it("R9 reports the production gate's refusal code", async () => {
    expect(await resolvePilotProgram(pin, request({ committedProgramHash: OTHER_HASH }))).toEqual({
      ok: false, code: "program-gate-refused", reason: "program-hash-mismatch",
    });
  });

  it.each(["csd", "tierKey", "committedProgramHash", "nowSeconds"])(
    "R10 refuses a throwing request getter for %s without throwing or invoking it",
    async (key) => {
      const input = request();
      let reads = 0;
      Object.defineProperty(input, key, { enumerable: true, get() { reads++; throw new Error("caller getter"); } });
      await expect(resolvePilotProgram(pin, input)).resolves.toEqual({ ok: false, code: "invalid-input" });
      expect(reads).toBe(0);
    },
  );

  it("R10 refuses a fractional current time without throwing", async () => {
    await expect(resolvePilotProgram(pin, request({ nowSeconds: 1.5 }))).resolves.toEqual({ ok: false, code: "invalid-input" });
  });

  it("refuses CSD accessors without invoking them", async () => {
    const csd = copyDefinition();
    let reads = 0;
    Object.defineProperty(csd, "description", { enumerable: true, get() { reads++; throw new Error("CSD getter"); } });
    await expect(resolvePilotProgram(pin, request({ csd }))).resolves.toEqual({ ok: false, code: "invalid-input" });
    expect(reads).toBe(0);
  });

  it.each([
    ["invalid pin before invalid request", { csdVersion: "bad" }, { nowSeconds: 1.5 }, "invalid-pin"],
    ["invalid request before placeholder pin", { programHash: ZERO_HASH }, { nowSeconds: 1.5 }, "invalid-input"],
    ["placeholder pin before expiration", { programHash: ZERO_HASH }, { nowSeconds: 2000 }, "placeholder-pin"],
    ["expiration before unknown ladder", { ladderDigest: OTHER_HASH }, { nowSeconds: 2000 }, "pin-expired"],
    ["unsupported tier before placeholder program", {}, { tierKey: "tier2", committedProgramHash: ZERO_HASH }, "unsupported-tier"],
  ])("preserves first failure: %s", async (_label, pinOverrides, inputOverrides, code) => {
    expect(await resolvePilotProgram({ ...pin, ...pinOverrides }, request(inputOverrides))).toEqual({ ok: false, code });
  });

  it("captures pin, request and CSD before asynchronous work", async () => {
    const suppliedPin = { ...pin };
    const csd = copyDefinition();
    const input = request({ csd });
    const pending = resolvePilotProgram(suppliedPin, input);
    suppliedPin.programHash = OTHER_HASH;
    suppliedPin.notAfter = 1200;
    input.tierKey = "tier0";
    input.committedProgramHash = OTHER_HASH;
    csd.description = "Changed after the call.";
    csd.evidence!.tier1!.required = [];
    expect(await pending).toMatchObject({ ok: true, tier: 1, programHash: PROGRAM_HASH, registryPins: [] });
  });
});

const UNIT = `0x${"1".repeat(64)}`;
const OTHER_UNIT = `0x${"2".repeat(64)}`;
const PACKAGE = `sha256:${"3".repeat(64)}`;
const OTHER_PACKAGE = `sha256:${"4".repeat(64)}`;
const buyer = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const buyerPublicKey = buyer.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const signature = sign(null, tierZeroBuyerApprovalPreimage(UNIT, PACKAGE), buyer.privateKey).toString("hex");
const approval = () => ({ unitId: UNIT, packageDigest: PACKAGE, signature });
const expected = () => ({ unitId: UNIT, packageDigest: PACKAGE, buyerPublicKey });

describe("tier-zero buyer approval", () => {
  it("A1 verifies the buyer's signature for the exact unit and package", () => {
    expect(verifyTierZeroBuyerApproval(approval(), expected())).toEqual({ ok: true });
  });

  it("pins the preimage's JSON key order and separation from digest signatures", () => {
    const text = new TextDecoder().decode(tierZeroBuyerApprovalPreimage(UNIT, PACKAGE));
    expect(text).toBe(`{"contract":"pcc.evidence.tier0-buyer-approval.v1","unitId":"${UNIT}","packageDigest":"${PACKAGE}"}`);
    expect(text.startsWith("{")).toBe(true);
    expect(text).not.toBe(new TextDecoder().decode(signingPreimage(PACKAGE)));
  });

  it("A2 refuses approval naming a different unit", () => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), unitId: OTHER_UNIT }, expected())).toEqual({ ok: false, code: "unit-mismatch" });
  });

  it("A2 refuses approval naming a different package", () => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), packageDigest: OTHER_PACKAGE }, expected())).toEqual({
      ok: false, code: "package-mismatch",
    });
  });

  it("A3 refuses a signature from another key", () => {
    const signature = sign(null, tierZeroBuyerApprovalPreimage(UNIT, PACKAGE), stranger.privateKey).toString("hex");
    expect(verifyTierZeroBuyerApproval({ ...approval(), signature }, expected())).toEqual({ ok: false, code: "bad-signature" });
  });

  it("A3 refuses a signature over the ordinary digest preimage", () => {
    const signature = sign(null, signingPreimage(PACKAGE), buyer.privateKey).toString("hex");
    expect(verifyTierZeroBuyerApproval({ ...approval(), signature }, expected())).toEqual({ ok: false, code: "bad-signature" });
  });

  it("A4 refuses an all-zero package digest", () => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), packageDigest: ZERO_DIGEST }, expected())).toEqual({ ok: false, code: "placeholder" });
  });

  it("A4 refuses uppercase unit hex", () => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), unitId: `0x${"A".repeat(64)}` }, expected())).toEqual({
      ok: false, code: "invalid-approval",
    });
  });

  it.each([
    ["approval unit", { unitId: "unit" }, {}],
    ["approval digest", { packageDigest: OTHER_HASH }, {}],
    ["signature", { signature: "ab" }, {}],
    ["buyer key", {}, { buyerPublicKey: "ab" }],
    ["expected unit", {}, { unitId: "unit" }],
    ["expected digest", {}, { packageDigest: OTHER_HASH }],
  ])("refuses malformed %s before signature checking", (_label, approvalOverrides, expectedOverrides) => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), ...approvalOverrides }, { ...expected(), ...expectedOverrides })).toEqual({
      ok: false, code: "invalid-approval",
    });
  });

  it.each([
    ["approval unit", { unitId: ZERO_HASH }, {}],
    ["expected unit", {}, { unitId: ZERO_HASH }],
    ["expected digest", {}, { packageDigest: ZERO_DIGEST }],
  ])("refuses a placeholder %s before comparing values", (_label, approvalOverrides, expectedOverrides) => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), ...approvalOverrides }, { ...expected(), ...expectedOverrides })).toEqual({
      ok: false, code: "placeholder",
    });
  });

  it("checks malformed approval before placeholders or mismatches", () => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), unitId: ZERO_HASH, signature: "bad" }, expected())).toEqual({
      ok: false, code: "invalid-approval",
    });
  });

  it("checks unit mismatch before package mismatch", () => {
    expect(verifyTierZeroBuyerApproval({ ...approval(), unitId: OTHER_UNIT, packageDigest: OTHER_PACKAGE }, expected())).toEqual({
      ok: false, code: "unit-mismatch",
    });
  });

  it.each(["approval", "expected"])("refuses a throwing %s getter without invoking it", (side) => {
    const suppliedApproval = approval();
    const suppliedExpected = expected();
    let reads = 0;
    Object.defineProperty(side === "approval" ? suppliedApproval : suppliedExpected, "unitId", {
      enumerable: true,
      get() { reads++; throw new Error("approval getter"); },
    });
    expect(() => verifyTierZeroBuyerApproval(suppliedApproval, suppliedExpected)).not.toThrow();
    expect(verifyTierZeroBuyerApproval(suppliedApproval, suppliedExpected)).toEqual({ ok: false, code: "invalid-approval" });
    expect(reads).toBe(0);
  });
});
