import { beforeEach, describe, expect, it } from "vitest";
import { CsdRegistry } from "./registry.js";
import type { CSD, CsdConstraint, CsdParameter } from "./schema.js";
import {
  CsdProfileWidensBaseError,
  PROFILE_NARROWING_RULES,
  type ProfileNarrowingRule,
} from "./profile-narrowing.js";

const BASE = "pcc://capabilities/n542-base/v1";
const BASE2 = "pcc://capabilities/n542-base2/v1";

const material: Extract<CsdParameter, { type: "enum" }> = {
  key: "material",
  type: "enum",
  label: "Material",
  required: true,
  options: [
    { value: "pla", label: "PLA" },
    { value: "petg", label: "PETG" },
    { value: "abs", label: "ABS" },
  ],
};
const temp: Extract<CsdParameter, { type: "number" }> = {
  key: "temp",
  type: "number",
  label: "Temperature",
  required: true,
  min: 180,
  max: 260,
  step: 5,
  unit: "C",
};
const note: Extract<CsdParameter, { type: "string" }> = {
  key: "note",
  type: "string",
  label: "Note",
  required: false,
  maxLength: 200,
};
const fan: Extract<CsdParameter, { type: "boolean" }> = {
  key: "fan",
  type: "boolean",
  label: "Fan",
  required: false,
  visibleWhen: { param: "material", equals: "abs" },
};
const color: CsdParameter = {
  key: "color",
  type: "string",
  label: "Color",
  required: false,
};
const absTemp: CsdConstraint = {
  key: "abs-temp",
  human: "ABS needs at least 230 C",
  severity: "error",
  when: [{ param: "material", operator: "equals", value: "abs" }],
  then: [{ action: "setMin", param: "temp", value: 230 }],
};
const evidence: NonNullable<CSD["evidence"]> = {
  tier0: { description: "Photo evidence", required: ["photo"] },
  tier1: {
    description: "Photo and log evidence",
    required: ["photo", "log"],
    primitives: [{ id: "prim.a", params: { minClass: 1 } }],
  },
};
const baseInvariant = {
  key: "base-invariant",
  human: "Temperature must be positive",
  severity: "error" as const,
  expression: "temp > 0",
};
const ownInvariant = {
  key: "profile-invariant",
  human: "Temperature must exceed 190 C",
  severity: "error" as const,
  expression: "temp > 190",
};

function base(): CSD {
  return {
    url: BASE,
    version: "1.0.0",
    status: "active",
    name: "N542 base",
    description: "N542 base capability",
    kind: "base",
    baseDefinition: null,
    parameters: [material, temp, note, fan],
    constraints: [absTemp],
    evidence,
    composition: {},
    invariants: [baseInvariant],
    pricing: { basePrice: "1.00", currency: "USDC" },
  };
}

function profile(id: string, overrides: Partial<CSD> = {}): CSD {
  return {
    url: `pcc://capabilities/n542-${id}/v1`,
    version: "1.0.0",
    status: "active",
    name: `N542 ${id}`,
    description: "N542 test profile",
    kind: "profile",
    baseDefinition: BASE,
    parameters: [],
    constraints: [],
    pricing: { basePrice: "2.00", currency: "USDC" },
    ...overrides,
  };
}

function bounds(key: string, then: CsdConstraint["then"]): CsdConstraint {
  return {
    key,
    human: `${key} bounds`,
    severity: "error",
    when: [{ param: "material", operator: "equals", value: "pla" }],
    then,
  };
}

describe("N542", () => {
  let registry: CsdRegistry;

  beforeEach(() => {
    registry = new CsdRegistry();
    registry.register(base());
    const { evidence: unusedEvidence, composition: unusedComposition, ...base2 } = base();
    registry.register({ ...base2, url: BASE2 });
  });

  function resolve(x: CSD): CSD {
    registry.register(x);
    return registry.resolve(x.url);
  }

  function refused(x: CSD, rule: ProfileNarrowingRule, key: string | null): CsdProfileWidensBaseError {
    registry.register(x);
    let error: unknown;
    try {
      registry.resolve(x.url);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CsdProfileWidensBaseError);
    expect(error).toMatchObject({ rule, key, url: x.url, base: x.baseDefinition });
    return error as CsdProfileWidensBaseError;
  }

  it("WR1 type: a restated parameter that changes type is refused", () => {
    refused(profile("wr1", {
      parameters: [{ key: "material", type: "string", label: "Material", required: true }],
    }), "type", "material");
  });

  it("WR2 required: a parameter the base requires cannot become optional", () => {
    refused(profile("wr2", { parameters: [{ ...temp, required: false }] }), "required", "temp");
  });

  it("WR3 visibility: a restated parameter keeps the base's visibleWhen", () => {
    refused(profile("wr3-temp", {
      parameters: [{ ...temp, visibleWhen: { param: "material", equals: "abs" } }],
    }), "visibility", "temp");
    const { visibleWhen, ...withoutVisibility } = fan;
    refused(profile("wr3-fan", { parameters: [withoutVisibility] }), "visibility", "fan");
  });

  it("WR4 number-range: min below or max above the base's range is refused", () => {
    for (const [min, max] of [[170, 260], [180, 300]]) {
      refused(profile(`wr4-${min}-${max}`, { parameters: [{ ...temp, min, max }] }), "number-range", "temp");
    }
  });

  it("WR5 number-unit: a restated number keeps the base's unit", () => {
    const { unit, ...withoutUnit } = temp;
    for (const [index, parameter] of [{ ...temp, unit: "F" }, withoutUnit].entries()) {
      refused(profile(`wr5-${index}`, { parameters: [parameter] }), "number-unit", "temp");
    }
  });

  it("WR6 enum-options: an option value the base lacks is refused", () => {
    refused(profile("wr6", {
      parameters: [{ ...material, options: [...material.options, { value: "tpu", label: "TPU" }] }],
    }), "enum-options", "material");
  });

  it("WR7 enum-multi: multi cannot turn on when the base's is off", () => {
    refused(profile("wr7", { parameters: [{ ...material, multi: true }] }), "enum-multi", "material");
  });

  it("WR8 string-length: maxLength cannot be dropped or raised", () => {
    const { maxLength, ...withoutMaxLength } = note;
    for (const [index, parameter] of [withoutMaxLength, { ...note, maxLength: 500 }].entries()) {
      refused(profile(`wr8-${index}`, { parameters: [parameter] }), "string-length", "note");
    }
  });

  it("WR9 constraint: a restated constraint must equal the base's", () => {
    const cases: CsdConstraint[] = [
      { ...absTemp, then: [{ action: "setMin", param: "temp", value: 200 }] },
      { ...absTemp, severity: "warning" },
    ];
    for (const [index, constraint] of cases.entries()) {
      refused(profile(`wr9-${index}`, { constraints: [constraint] }), "constraint", "abs-temp");
    }
  });

  it("WR9b constraint: a new constraint cannot set a bound outside the base's range", () => {
    const cases = [
      bounds("pla-low", [{ action: "setMin", param: "temp", value: 150 }]),
      bounds("pla-high", [{ action: "setMax", param: "temp", value: 300 }]),
      bounds("pla-nan", [{ action: "setMin", param: "temp", value: "warm" }]),
    ];
    for (const constraint of cases) {
      refused(profile(`wr9b-${constraint.key}`, { constraints: [constraint] }), "constraint", constraint.key);
    }
  });

  it("WR10 evidence: a dropped tier, item or primitive, or a changed primitive, is refused", () => {
    const cases: NonNullable<CSD["evidence"]>[] = [
      { tier0: evidence.tier0 },
      { ...evidence, tier1: { ...evidence.tier1, required: ["photo"] } },
      { ...evidence, tier1: { description: evidence.tier1.description, required: ["photo", "log"] } },
      { ...evidence, tier1: { ...evidence.tier1, primitives: [{ id: "prim.a", params: { minClass: 0 } }] } },
    ];
    for (const [index, value] of cases.entries()) {
      refused(profile(`wr10-${index}`, { evidence: value }), "evidence", "tier1");
    }
  });

  it("WR10b evidence: a tier name the base lacks is refused, and no evidence means no tiers", () => {
    refused(profile("wr10b-added", {
      evidence: { ...evidence, tier2: { description: "Extra tier", required: ["video"] } },
    }), "evidence", "tier2");
    refused(profile("wr10b-no-base-evidence", {
      baseDefinition: BASE2,
      evidence: { tier0: evidence.tier0 },
    }), "evidence", "tier0");
  });

  it("WR11 composition: a block that differs from the base's is refused", () => {
    refused(profile("wr11", { composition: { requiredEffects: [] } }), "composition", null);
  });

  it("WR11b composition: a block on a CSD whose base has none is refused", () => {
    refused(profile("wr11b", { baseDefinition: BASE2, composition: {} }), "composition", null);
  });

  it("WR12 new-parameter: a profile cannot add a parameter", () => {
    refused(profile("wr12", { parameters: [color] }), "new-parameter", "color");
  });

  it("K1 chain: a CSD is checked against its resolved parent", () => {
    const c = profile("k1-c", { parameters: [{ ...temp, min: 200, max: 240 }] });
    registry.register(c);
    refused(profile("k1-d", {
      baseDefinition: c.url,
      parameters: [{ ...material, options: [...material.options, { value: "tpu", label: "TPU" }] }],
    }), "enum-options", "material");
  });

  it("K2 kind: a base or workflow CSD that names a base is checked too", () => {
    for (const kind of ["base", "workflow"] as const) {
      refused(profile(`k2-${kind}`, {
        kind,
        parameters: [{ ...temp, max: 300 }],
      }), "number-range", "temp");
    }
  });

  it("K3 extension: an extension that widens a restated parameter is refused", () => {
    refused(profile("k3", {
      kind: "extension",
      parameters: [{ ...material, options: [...material.options, { value: "tpu", label: "TPU" }] }],
    }), "enum-options", "material");
  });

  it("K4 order: the first failing rule in table order, and its first key, name the error", () => {
    refused(profile("k4", {
      parameters: [
        { ...temp, required: false },
        { ...material, required: false, options: [...material.options, { value: "tpu", label: "TPU" }] },
      ],
    }), "required", "temp");
  });

  it("K5 duplicates: every restated entry is checked, not only the copy the merge keeps", () => {
    refused(profile("k5", {
      parameters: [{ ...temp, max: 300 }, { ...temp, max: 240 }],
    }), "number-range", "temp");
  });

  it("M1 message: fixed text naming the rule, with url, base, rule and key as fields", () => {
    const x = profile("m1", {
      parameters: [{ ...material, options: [...material.options, { value: "tpu", label: "TPU" }] }],
    });
    const error = refused(x, "enum-options", "material");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CsdProfileWidensBaseError);
    expect(error.name).toBe("CsdProfileWidensBaseError");
    expect(error.message).toBe("CSD profile widens its base (enum-options)");
    expect(error.message).not.toContain("not found");
    expect(error.message).not.toContain(x.url);
    expect(error.message).not.toContain("material");
    expect(error.url).toBe(x.url);
    expect(error.base).toBe(BASE);
    expect(error.rule).toBe("enum-options");
    expect(error.key).toBe("material");
    expect(PROFILE_NARROWING_RULES).toEqual([
      "type", "required", "visibility", "number-range", "number-unit", "enum-options",
      "enum-multi", "string-length", "constraint", "evidence", "composition", "new-parameter",
    ]);
    expect(Object.isFrozen(PROFILE_NARROWING_RULES)).toBe(true);
  });

  it("G1 a CSD that narrows under every rule at once resolves to the expected merge", () => {
    const x = profile("g1", {
      parameters: [
        { ...material, options: material.options.slice(0, 2) },
        { ...temp, min: 200, max: 240 },
        { ...note, required: true, maxLength: 100 },
      ],
      constraints: [absTemp, bounds("pla-mid", [{ action: "setMax", param: "temp", value: 240 }])],
      evidence: structuredClone(evidence),
      composition: {},
    });
    expect(resolve(x)).toStrictEqual({
      url: "pcc://capabilities/n542-g1/v1",
      version: "1.0.0",
      status: "active",
      name: "N542 g1",
      description: "N542 test profile",
      kind: "profile",
      baseDefinition: "pcc://capabilities/n542-base/v1",
      parameters: [
        {
          key: "material", type: "enum", label: "Material", required: true,
          options: [{ value: "pla", label: "PLA" }, { value: "petg", label: "PETG" }],
        },
        {
          key: "temp", type: "number", label: "Temperature", required: true,
          min: 200, max: 240, step: 5, unit: "C",
        },
        { key: "note", type: "string", label: "Note", required: true, maxLength: 100 },
        {
          key: "fan", type: "boolean", label: "Fan", required: false,
          visibleWhen: { param: "material", equals: "abs" },
        },
      ],
      constraints: [
        {
          key: "abs-temp", human: "ABS needs at least 230 C", severity: "error",
          when: [{ param: "material", operator: "equals", value: "abs" }],
          then: [{ action: "setMin", param: "temp", value: 230 }],
        },
        {
          key: "pla-mid", human: "pla-mid bounds", severity: "error",
          when: [{ param: "material", operator: "equals", value: "pla" }],
          then: [{ action: "setMax", param: "temp", value: 240 }],
        },
      ],
      evidence: {
        tier0: { description: "Photo evidence", required: ["photo"] },
        tier1: {
          description: "Photo and log evidence", required: ["photo", "log"],
          primitives: [{ id: "prim.a", params: { minClass: 1 } }],
        },
      },
      composition: {},
      invariants: [{
        key: "base-invariant", human: "Temperature must be positive",
        severity: "error", expression: "temp > 0",
      }],
      pricing: { basePrice: "2.00", currency: "USDC" },
      discovery: undefined,
      adapter: undefined,
    });
  });

  it("G2 an identical restatement resolves", () => {
    const b = registry.get(BASE)!;
    const resolved = resolve(profile("g2-identical", {
      parameters: structuredClone(b.parameters),
      constraints: structuredClone(b.constraints),
      evidence: structuredClone(b.evidence),
      composition: {},
    }));
    expect(resolved.parameters).toEqual(b.parameters);
    expect(resolved.constraints).toEqual(b.constraints);
    expect(resolved.evidence).toEqual(b.evidence);
    expect(resolved.composition).toEqual(b.composition);
    const b2 = registry.get(BASE2)!;
    expect(b2.evidence).toBeUndefined();
    expect(b2.composition).toBeUndefined();
    const empty = resolve(profile("g2-empty-evidence", { baseDefinition: BASE2, evidence: {} }));
    expect(empty.evidence).toEqual({});
    expect(empty.parameters).toEqual(b2.parameters);
    expect(empty.constraints).toEqual(b2.constraints);
    expect(empty.composition).toBeUndefined();
  });

  it("G3 a profile that restates nothing inherits its base", () => {
    const resolved = resolve(profile("g3", { parameters: [], constraints: [] }));
    const b = registry.get(BASE)!;
    expect(resolved.parameters).toEqual(b.parameters);
    expect(resolved.constraints).toEqual(b.constraints);
    expect(resolved.evidence).toEqual(b.evidence);
    expect(resolved.composition).toEqual(b.composition);
  });

  it("G4 a base resolves as registered", () => {
    expect(registry.resolve(BASE)).toBe(registry.get(BASE));
  });

  it("G5 an extension adds a parameter", () => {
    const resolved = resolve(profile("g5", { kind: "extension", parameters: [color] }));
    expect(resolved.parameters).toEqual([...registry.get(BASE)!.parameters, color]);
  });

  it("G6 a CSD's own fields change freely", () => {
    const x = profile("g6", {
      $schema: "https://example.test/csd/profile-schema",
      version: "2.1.0",
      status: "draft",
      name: "Custom N542 capability",
      description: "Custom profile description",
      kind: "extension",
      discovery: { protocols: ["custom"], detect: { model: "custom-model" } },
      adapter: {
        type: "custom",
        configSchema: { port: "string" },
        commands: { print: { description: "Custom print", input: "job", output: "receipt" } },
      },
      pricing: { basePrice: "9.00", currency: "USD", unit: "job", minimumCharge: "10.00" },
      parameters: [
        {
          ...material, label: "Custom material", description: "Material description", order: 4,
          group: "Custom", defaultValue: "petg", pricingImpact: { mode: "flat", value: 1 },
          options: material.options.map((option) => ({
            ...option, label: `Custom ${option.label}`, description: `Custom ${option.value}`,
            pricingImpact: { mode: "percent", value: 2 },
          })),
        },
        {
          ...temp, label: "Custom temp", description: "Temperature description", order: 3,
          group: "Custom", step: 7, defaultValue: 201, pricingImpact: { mode: "per_unit", value: 3 },
        },
        {
          ...note, label: "Custom note", description: "Note description", order: 2,
          group: "Custom", defaultValue: "Custom note", placeholder: "Write a note",
          pricingImpact: { mode: "multiplier", value: 4 },
        },
        {
          ...fan, label: "Custom fan", description: "Fan description", order: 1,
          group: "Custom", defaultValue: true, pricingImpact: { mode: "flat", value: 5 },
        },
      ],
      evidence: {
        tier0: { ...evidence.tier0, description: "Custom tier zero" },
        tier1: { ...evidence.tier1, description: "Custom tier one" },
      },
      composition: {},
    });
    const resolved = resolve(x);
    for (const field of [
      "$schema", "url", "version", "status", "name", "description", "kind", "baseDefinition",
      "discovery", "adapter", "pricing", "parameters", "evidence",
    ] as const) {
      expect(resolved[field]).toEqual(x[field]);
    }
  });

  it("G7 a profile adds an item and a primitive to one of the base's tiers", () => {
    const added = {
      ...evidence,
      tier1: {
        ...evidence.tier1,
        required: [...evidence.tier1.required, "video"],
        primitives: [...evidence.tier1.primitives!, { id: "prim.b" }],
      },
    };
    expect(resolve(profile("g7", { evidence: added })).evidence).toEqual(added);
  });

  it("G8 the base's invariants survive", () => {
    expect(resolve(profile("g8", { invariants: [ownInvariant] })).invariants)
      .toEqual([baseInvariant, ownInvariant]);
  });

  it("G9 a new constraint may set bounds inside the base's range", () => {
    const plaMid = bounds("pla-mid", [
      { action: "setMin", param: "temp", value: 200 },
      { action: "setMax", param: "temp", value: "240" },
    ]);
    expect(resolve(profile("g9", { constraints: [plaMid] })).constraints).toEqual([absTemp, plaMid]);
  });
});
