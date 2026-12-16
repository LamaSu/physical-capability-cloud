import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CONTRACT_CHARGING_METHODS,
  CONTRACT_INTAKE_FIELDS,
  CONTRACT_INTAKE_GROUPS,
  CONTRACT_INTAKE_REFERENCES,
  INTAKE_FIELDS,
  INTAKE_FIELD_CLASSES,
  INTAKE_FORBIDDEN_KEYS,
  INTAKE_GROUPS,
  INTAKE_MILESTONES,
  buildFormHtml,
  buildIntakeJsonSchema,
  type ContractIntakeFieldDef,
} from "../onboarding/intake/index.js";

const byId = new Map(CONTRACT_INTAKE_FIELDS.map((field) => [field.id, field]));
const existingById = new Map(INTAKE_FIELDS.map((field) => [field.id, field]));

function field(id: string): ContractIntakeFieldDef {
  const found = byId.get(id);
  expect(found, `missing contract question: ${id}`).toBeDefined();
  return found!;
}

/** Inspect nested schemas too: an optional object member must not hide a default. */
function schemaNodes(root: z.ZodTypeAny): z.ZodTypeAny[] {
  const nodes: z.ZodTypeAny[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (value instanceof z.ZodType) {
      nodes.push(value);
      visit(value._def);
      if (value instanceof z.ZodObject) visit(value.shape);
      return;
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(root);
  return nodes;
}

describe("contract intake registry", () => {
  it("covers inputs, acceptance, failure, hand-over and charging with independent groups", () => {
    expect(CONTRACT_INTAKE_GROUPS).toEqual([
      "inputs", "acceptance", "failure", "handover", "charging",
    ]);
    expect(new Set(CONTRACT_INTAKE_GROUPS).size).toBe(CONTRACT_INTAKE_GROUPS.length);
    for (const group of CONTRACT_INTAKE_GROUPS) {
      expect(INTAKE_GROUPS).not.toContain(group);
      expect(CONTRACT_INTAKE_FIELDS.some((question) => question.group === group)).toBe(true);
    }
    expect([...byId.keys()].sort()).toEqual([
      "contract.acceptance.criteria",
      "contract.acceptance.reviewProcess",
      "contract.charging.measurementAndCap",
      "contract.charging.model",
      "contract.charging.proofLevelTerms",
      "contract.failure.partialPayment",
      "contract.failure.refund",
      "contract.failure.retry",
      "contract.failure.spoiledMaterial",
      "contract.handover.delivery",
      "contract.handover.outputs",
      "contract.handover.responsibility",
      "contract.inputs.buyerResponsibilities",
      "contract.inputs.execution",
      "contract.inputs.files",
      "contract.inputs.preparation",
      "contract.inputs.queue",
      "contract.inputs.runtime",
    ]);
  });

  it("has permanent, unique contract IDs that never clash with device intake", () => {
    expect(new Set(CONTRACT_INTAKE_FIELDS.map((question) => question.id)).size)
      .toBe(CONTRACT_INTAKE_FIELDS.length);
    for (const question of CONTRACT_INTAKE_FIELDS) {
      expect(question.id).toMatch(/^contract\.[a-z]+\.[A-Za-z]+$/);
      expect(question.id.split(".")[1]).toBe(question.group);
      expect(existingById.has(question.id)).toBe(false);
    }
  });

  it("retains every field-definition property and uses existing milestones only", () => {
    const requiredProperties = [
      "id", "group", "class", "question", "why", "fills", "requiredFor", "ifUnknown", "valueSchema",
    ];
    for (const question of CONTRACT_INTAKE_FIELDS) {
      for (const property of requiredProperties) expect(question).toHaveProperty(property);
      expect(CONTRACT_INTAKE_GROUPS).toContain(question.group);
      expect(INTAKE_FIELD_CLASSES).toContain(question.class);
      expect(question.question.trim().length).toBeGreaterThan(0);
      expect(question.why.trim().length).toBeGreaterThan(0);
      expect(question.fills.length).toBeGreaterThan(0);
      for (const fill of question.fills) {
        expect(fill.artifact.trim().length).toBeGreaterThan(0);
        expect(fill.path.trim().length).toBeGreaterThan(0);
      }
      expect(question.requiredFor.length).toBeGreaterThan(0);
      for (const milestone of question.requiredFor) expect(INTAKE_MILESTONES).toContain(milestone);
      expect(Object.keys(question.ifUnknown)).toHaveLength(1);
      const nextStep = "check" in question.ifUnknown ? question.ifUnknown.check : question.ifUnknown.research;
      expect(nextStep.trim().length).toBeGreaterThan(0);
      expect(question.valueSchema).toBeInstanceOf(z.ZodType);
    }
  });

  it("classifies discoverable facts like device intake and reserves decisions for the person", () => {
    const comparableFields = {
      "contract.inputs.files": "device.adapterType",
      "contract.inputs.preparation": "capability.parameters",
      "contract.inputs.execution": "device.adapterType",
      "contract.inputs.queue": "device.firmware",
      "contract.inputs.runtime": "device.firmware",
      "contract.handover.outputs": "device.adapterType",
    };
    for (const [id, comparableId] of Object.entries(comparableFields)) {
      expect(field(id).class).toBe(existingById.get(comparableId)!.class);
    }
    for (const question of CONTRACT_INTAKE_FIELDS) {
      if (!(question.id in comparableFields)) expect(question.class, question.id).toBe("C");
    }
  });

  it("references existing setup facts without asking for their values again", () => {
    const expectedReferences = {
      device: ["device.vendor", "device.model", "device.firmware", "device.adapterType", "capability.type"],
      limits: ["capability.parameters", ...INTAKE_FIELDS.filter((question) => question.group === "safety").map((question) => question.id)],
      evidence: INTAKE_FIELDS.filter((question) => question.group === "evidence").map((question) => question.id),
      materials: INTAKE_FIELDS.filter((question) => question.group === "consumables" || question.group === "calibration").map((question) => question.id),
      timing: INTAKE_FIELDS.filter((question) => question.group === "availability" || question.group === "sla").map((question) => question.id),
      pricing: INTAKE_FIELDS.filter((question) => question.group === "pricing").map((question) => question.id),
      payout: INTAKE_FIELDS.filter((question) => question.group === "payout").map((question) => question.id),
    };
    expect(Object.keys(CONTRACT_INTAKE_REFERENCES).sort()).toEqual(Object.keys(expectedReferences).sort());
    for (const [topic, ids] of Object.entries(CONTRACT_INTAKE_REFERENCES)) {
      expect(new Set(ids).size, topic).toBe(ids.length);
      for (const id of ids) {
        expect(existingById.has(id), `${topic}: ${id}`).toBe(true);
        expect(byId.has(id)).toBe(false);
      }
      expect(ids).toEqual(expect.arrayContaining(expectedReferences[topic as keyof typeof expectedReferences]));
    }
    const existingTargets = INTAKE_FIELDS
      .filter((question) => ["pricing", "payout", "safety", "evidence"].includes(question.group))
      .flatMap((question) => question.fills);
    for (const question of CONTRACT_INTAKE_FIELDS) {
      for (const target of question.fills) expect(existingTargets).not.toContainEqual(target);
    }
  });

  it("never defaults price, payout or failure terms or lets research decide them", () => {
    const protectedFields = [
      ...CONTRACT_INTAKE_FIELDS.filter((question) => question.group === "failure" || question.group === "charging"),
      ...INTAKE_FIELDS.filter((question) => question.group === "pricing" || question.group === "payout"),
    ];
    for (const question of protectedFields) {
      expect(question.class, question.id).toBe("C");
      expect(question.neverDefault, question.id).toBe(true);
      expect(question.ifUnknown && "check" in question.ifUnknown, question.id).toBe(true);
      expect(question.valueSchema.safeParse(undefined).success, question.id).toBe(false);
      expect(schemaNodes(question.valueSchema).some((node) => node instanceof z.ZodDefault), question.id).toBe(false);
    }
    for (const question of CONTRACT_INTAKE_FIELDS.filter((entry) => entry.group === "failure" || entry.group === "charging")) {
      const nextStep = question.ifUnknown as { check: string };
      expect(nextStep.check, question.id).toMatch(/decid|choose|confirm|agree|review/i);
      expect(nextStep.check, question.id).toMatch(/you|person|operator/i);
    }
    for (const question of CONTRACT_INTAKE_FIELDS) {
      expect(schemaNodes(question.valueSchema).some((node) => node instanceof z.ZodDefault), question.id).toBe(false);
    }
  });

  it("asks for planned terms and never accepts structured verification, proof-level or hash assertions", () => {
    const forbidden = [...INTAKE_FORBIDDEN_KEYS, "proofLevel", "selectedProofLevel", "resultVerified"];
    for (const question of CONTRACT_INTAKE_FIELDS) {
      for (const key of forbidden) {
        const attempted = question.id === "contract.charging.model"
          ? { method: "per-job", [key]: "derived downstream" }
          : { [key]: "derived downstream" };
        expect(question.valueSchema.safeParse(attempted).success, `${question.id}: ${key}`).toBe(false);
      }
      for (const fill of question.fills) {
        const segments = `${fill.artifact}.${fill.path}`.split(/[.\[\]/]+/);
        expect(segments.some((segment) => forbidden.includes(segment)), question.id).toBe(false);
      }
    }
    for (const id of ["contract.acceptance.criteria", "contract.acceptance.reviewProcess", "contract.charging.proofLevelTerms"]) {
      expect(field(id).class).toBe("C");
      expect(field(id).valueSchema.safeParse(true).success).toBe(false);
      expect(field(id).valueSchema.safeParse("Terms to review with the person before a job is offered.").success).toBe(true);
    }
  });

  it("keeps the original device groups, JSON schema and printable form unchanged", () => {
    expect(INTAKE_GROUPS).toEqual([
      "identity", "device", "location", "network", "safety", "consumables", "calibration",
      "evidence", "capability", "pricing", "payout", "availability", "sla",
    ]);
    expect(INTAKE_FIELDS).toHaveLength(42);
    const schema = `${JSON.stringify(buildIntakeJsonSchema(), null, 2)}\n`;
    const form = buildFormHtml(INTAKE_FIELDS);
    expect(schema).toBe(readFileSync(new URL("../onboarding/intake/device-intake.schema.json", import.meta.url), "utf8"));
    expect(form).toBe(readFileSync(new URL("../../../../docs/onboarding/intake/form.html", import.meta.url), "utf8"));
    for (const question of CONTRACT_INTAKE_FIELDS) {
      expect(schema).not.toContain(question.id);
      expect(form).not.toContain(question.id);
    }
  });
});

describe("contract charging choices", () => {
  it("lists every expressible method and accepts the person's selection without a default", () => {
    expect(CONTRACT_CHARGING_METHODS).toEqual([
      "per-job", "per-unit-capped", "per-hour-capped", "fixed-per-proof-level",
    ]);
    const model = field("contract.charging.model");
    for (const method of CONTRACT_CHARGING_METHODS) {
      expect(model.valueSchema.parse({ method })).toEqual({ method });
      expect(model.valueSchema.parse({ method, notes: "Terms still require the person's agreement." }))
        .toEqual({ method, notes: "Terms still require the person's agreement." });
    }
    expect(model.valueSchema.safeParse({}).success).toBe(false);
    expect(model.valueSchema.safeParse({ method: "per-job", notes: " " }).success).toBe(false);
    expect(model.question).toMatch(/per job/i);
    expect(model.question).toMatch(/per unit.*cap/i);
    expect(model.question).toMatch(/per hour.*cap/i);
    expect(model.question).toMatch(/fixed.*proof level/i);
  });

  it("records any other way to charge as free text for later consideration", () => {
    const model = field("contract.charging.model");
    for (const description of [
      "Reserved capacity with a cancellation policy decided by the person.",
      "A deposit and bond arrangement to discuss later.",
      "A custom arrangement that does not have an agreement rule yet.",
    ]) {
      expect(model.valueSchema.parse({ method: "other", description })).toEqual({ method: "other", description });
    }
    expect(model.valueSchema.safeParse({ method: "other" }).success).toBe(false);
    expect(model.valueSchema.safeParse({ method: "other", description: " " }).success).toBe(false);
    expect(`${model.question} ${model.why}`).toMatch(/other|another|any/i);
    expect(`${model.question} ${model.why}`).toMatch(/later|record/i);
  });

  it("requires substantive answers rather than empty strings for every question", () => {
    for (const question of CONTRACT_INTAKE_FIELDS) {
      expect(question.valueSchema.safeParse(undefined).success, question.id).toBe(false);
      expect(question.valueSchema.safeParse(null).success, question.id).toBe(false);
      expect(question.valueSchema.safeParse("").success, question.id).toBe(false);
      expect(question.valueSchema.safeParse(" \n ").success, question.id).toBe(false);
    }
  });
});
