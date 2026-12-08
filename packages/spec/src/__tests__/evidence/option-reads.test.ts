/**
 * N503 P5: evidence code reads each optional option only as an own property, as
 * `Object.hasOwn(o, "k") ? o.k : undefined`, and an option read more than once is read once, into a local.
 * Per option: (i) an inherited value is ignored; (ii) an own undefined is absent; (iii) an own value is used; (iv) so is
 * one on a frozen object with no prototype; (v) no options, or undefined, take the defaults; (vi) an own getter is read
 * once; (vii) a non-enumerable own value is used too, at one option in each group.
 * detectDrifts reads cwmStep inside one try around its three step checks, so a cwmStep getter that throws skips those
 * checks and detectDrifts still returns (D.cwmStep.throw).
 */
import { describe, expect, it } from "vitest";
import type { CsdEvidenceTier } from "../../csd/schema.js";
import { buildEvidenceTiersFromEmits } from "../../evidence/emitter-manifest.js";
import { EVIDENCE_PRIMITIVES } from "../../evidence/primitives.js";
import { detectDrifts, type DriftDetectionContext } from "../../evidence/verifiers/index.js";
import { makeExecutionLogVerifier, type ExecutionLogVerifierDeps } from "../../evidence/verifiers/oracle-binding.js";
import type { SHA256 } from "../../types/common.js";
import type { CWMStep } from "../../types/cwm.js";
import type { EvidenceEvent, EvidenceEventType } from "../../types/evidence.js";

type Variant = "i" | "ii" | "iii" | "iv" | "vii";
const VARIANTS: readonly Variant[] = ["i", "ii", "iii", "iv"];
/** One option in each group also gets (vii). */
const WITH_VII: readonly Variant[] = [...VARIANTS, "vii"];
const SAYS: Record<Variant | "vi", string> = {
  i: "ignores an inherited",
  ii: "takes as absent an own undefined",
  iii: "uses an own",
  iv: "uses, on a frozen object with no prototype, an own",
  vi: "reads once an own",
  vii: "uses a non-enumerable own",
};
const title = (id: string, fn: string, key: string, cell: Variant | "vi") => `${id}.${key}.${cell}: ${fn} ${SAYS[cell]} ${key}`;
/** (i) and (ii) answer as with no option at all. */
const absent = (v: Variant) => v === "i" || v === "ii";

function inherit<T extends object>(inherited: object, own: T): T {
  return Object.assign(Object.create(inherited) as T, own);
}
function bare<T extends object>(own: T): T {
  return Object.freeze(Object.assign(Object.create(null) as T, own));
}
/** `own` with `key` set as variant `v` says. */
function shaped<T extends object>(v: Variant, own: T, key: string, value: unknown): T {
  if (v === "i") return inherit({ [key]: value }, own);
  if (v === "ii") return { ...own, [key]: undefined };
  if (v === "iii") return { ...own, [key]: value };
  if (v === "vii") return Object.defineProperty({ ...own }, key, { value });
  return bare({ ...own, [key]: value });
}
/** `own` plus an own enumerable getter for each key of `values`, each counting its reads. */
function counted<T extends object>(own: T, values: Record<string, unknown>): { args: T; reads: Record<string, number> } {
  const reads: Record<string, number> = {};
  const args = { ...own };
  for (const [key, value] of Object.entries(values)) {
    reads[key] = 0;
    Object.defineProperty(args, key, { enumerable: true, configurable: true, get: () => { reads[key] = (reads[key] ?? 0) + 1; return value; } });
  }
  return { args, reads };
}

const RECEIPT_CORE = [
  { id: "decl.self_attested" },
  { id: "ident.registered_key" },
  { id: "receipt.kernel_signed" },
  { id: "confirm.execution_mode", params: { expected: "real" } },
  { id: "artifact.hash", params: { mode: "plain" } },
];
const TWO_HOP = [{ id: "decl.self_attested" }, { id: "confirm.execution_mode", params: { expected: "real" } }];
/** A copy of the vocabulary with receipt.kernel_signed's pre-v3 ident.registered_key dependency restored. */
const restoredIndex = () =>
  new Map(EVIDENCE_PRIMITIVES.map((p) => [p.id, p.id === "receipt.kernel_signed" ? { ...p, dependsOn: ["ident.registered_key"] } : p]));
const tier1Ids = (evidence: Record<string, CsdEvidenceTier>) => (evidence.tier1?.primitives ?? []).map((p) => p.id);

function ev(type: EvidenceEventType, timestamp: string): EvidenceEvent {
  return {
    id: `ev-${String(type)}`,
    type,
    timestamp,
    source: { deviceId: "d1", deviceType: "plc" as EvidenceEvent["source"]["deviceType"], kernelId: "k1" },
    payload: {},
    hash: `sha256:${"a".repeat(64)}` as SHA256,
  };
}
/** It ran 60 s and the step expects 100 minutes, so the duration check raises an alert only with the step. */
const CTX: DriftDetectionContext = {
  evidenceEvents: [ev("execution_started", new Date(0).toISOString()), ev("execution_completed", new Date(60_000).toISOString())],
  assuranceTier: 0,
};
const STEP = { id: "s1", capability: "3d_printing", params: {}, assuranceTier: 0, dependsOn: [], estimatedDuration: 100 } as CWMStep;
/** detectDrifts's alerts without their timestamps: the duration check stamps the clock's time. */
const drifts = (ctx: DriftDetectionContext) => detectDrifts(ctx).map(({ timestamp: _t, ...rest }) => rest);
/** Readings that raise an alert whenever their check runs, with a step or none: -1 W of power and -300 degrees. */
const POWER: EvidenceEvent = { ...ev("power_profile_summary", new Date(20_000).toISOString()), payload: { avgWatts: -1 } };
const TEMP: EvidenceEvent = { ...ev("temperature_log", new Date(40_000).toISOString()), payload: { temperature: -300 } };
/** CTX with both readings, so a step check that runs shows in the alerts. */
const LIVE: DriftDetectionContext = { ...CTX, evidenceEvents: [...CTX.evidenceEvents, POWER, TEMP] };

const DEPS: ExecutionLogVerifierDeps = { expectedSigner: "kernel-1", verifyBundleSignature: () => false, verifyKernelSignature: () => false };
const MIN_ZERO = "TypeError: makeExecutionLogVerifier: minEntries must be an integer >= 1 (got 0)";
/** The built verifier's id, or what the factory threw. */
function built(deps: ExecutionLogVerifierDeps): { id: string } | { threw: string } {
  try {
    return { id: makeExecutionLogVerifier(deps).id };
  } catch (error) {
    return { threw: String(error) };
  }
}

describe("N503 P5: evidence options are read only as own properties", () => {
  describe("B: buildEvidenceTiersFromEmits's index and maxTier", () => {
    for (const v of VARIANTS) it(title("B", "buildEvidenceTiersFromEmits", "index", v), () => {
      const got = buildEvidenceTiersFromEmits(TWO_HOP, shaped(v, {}, "index", restoredIndex()));
      expect(got).toEqual(absent(v) ? buildEvidenceTiersFromEmits(TWO_HOP) : buildEvidenceTiersFromEmits(TWO_HOP, { index: restoredIndex() }));
      expect(tier1Ids(got).includes("ident.registered_key")).toBe(!absent(v));
    });
    for (const v of WITH_VII) it(title("B", "buildEvidenceTiersFromEmits", "maxTier", v), () => {
      const got = buildEvidenceTiersFromEmits(RECEIPT_CORE, shaped(v, {}, "maxTier", 0));
      expect(Object.keys(got)).toEqual(absent(v) ? ["tier0", "tier1"] : ["tier0"]);
      expect(got).toEqual(absent(v) ? buildEvidenceTiersFromEmits(RECEIPT_CORE) : buildEvidenceTiersFromEmits(RECEIPT_CORE, { maxTier: 0 }));
    });
    it("B.v: buildEvidenceTiersFromEmits takes the defaults with no options, or undefined", () => {
      const defaults = buildEvidenceTiersFromEmits(RECEIPT_CORE, {});
      expect(Object.keys(defaults)).toEqual(["tier0", "tier1"]);
      expect(buildEvidenceTiersFromEmits(RECEIPT_CORE)).toEqual(defaults);
      expect(buildEvidenceTiersFromEmits(RECEIPT_CORE, undefined)).toEqual(defaults);
    });
  });

  describe("D: detectDrifts's cwmStep", () => {
    for (const v of WITH_VII) it(title("D", "detectDrifts", "cwmStep", v), () => {
      const got = drifts(shaped(v, CTX, "cwmStep", STEP));
      expect(got).toEqual(absent(v) ? drifts(CTX) : drifts({ ...CTX, cwmStep: STEP }));
      expect(got.some((a) => a.type === "duration_mismatch")).toBe(!absent(v));
    });
    it(title("D", "detectDrifts", "cwmStep", "vi"), () => {
      const c = counted(CTX, { cwmStep: STEP });
      expect(drifts(c.args)).toEqual(drifts({ ...CTX, cwmStep: STEP }));
      expect(c.reads).toEqual({ cwmStep: 1 });
    });
    it("D.cwmStep.throw: detectDrifts skips its step checks, and still returns, when an own cwmStep getter throws", () => {
      expect(drifts(LIVE).map((a) => a.type)).toEqual(["power_anomaly", "temperature_excursion", "sensor_gap"]);
      const ctx = Object.defineProperty({ ...LIVE }, "cwmStep", {
        enumerable: true,
        get: () => {
          throw new Error("cwmStep getter");
        },
      }) as DriftDetectionContext;
      let threw: string | undefined;
      let got: ReturnType<typeof drifts> = [];
      try {
        got = drifts(ctx);
      } catch (error) {
        threw = String(error);
      }
      expect({ threw, types: got.map((a) => a.type) }).toEqual({ threw: undefined, types: ["sensor_gap"] });
      expect(got).toEqual(drifts(LIVE).filter((a) => a.type === "sensor_gap"));
    });
    it("D.try1: detectDrifts keeps step 1's own try, so a throw in the duration check still lets the power check alert", () => {
      const step = Object.defineProperty({ ...STEP }, "estimatedDuration", {
        enumerable: true,
        get: () => {
          throw new Error("estimatedDuration getter");
        },
      }) as CWMStep;
      const ctx: DriftDetectionContext = { ...CTX, evidenceEvents: [...CTX.evidenceEvents, POWER], cwmStep: step };
      expect(drifts(ctx).map((a) => a.type)).toEqual(["power_anomaly", "sensor_gap"]);
    });
    it("D.try2: detectDrifts keeps step 2's own try, so a throw in the power check still lets the temperature check alert", () => {
      const payload = Object.defineProperty({}, "avgWatts", {
        enumerable: true,
        get: () => {
          throw new Error("avgWatts getter");
        },
      }) as EvidenceEvent["payload"];
      const ctx: DriftDetectionContext = { ...CTX, evidenceEvents: [...CTX.evidenceEvents, { ...POWER, payload }, TEMP] };
      expect(drifts(ctx).map((a) => a.type)).toEqual(["temperature_excursion", "sensor_gap"]);
    });
  });

  describe("X: makeExecutionLogVerifier's minEntries", () => {
    for (const v of WITH_VII) it(title("X", "makeExecutionLogVerifier", "minEntries", v), () => {
      expect(built(shaped(v, DEPS, "minEntries", 0))).toEqual(absent(v) ? { id: "machine.execution_log" } : { threw: MIN_ZERO });
    });
  });

});
