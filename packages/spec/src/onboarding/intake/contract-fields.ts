/**
 * Operator contract design intake. This registry adds context for a future
 * design; it neither compiles an agreement nor authorizes execution or payment.
 * A/B facts are found by the agent; C answers are decisions only the person can
 * make. Existing device facts are reused by id, never asked under a new id.
 *
 * Keep this separate from INTAKE_FIELDS/INTAKE_GROUPS: the device record,
 * validator, JSON schema and printable form continue to describe device setup.
 * All fills below are proposed design context, never verification results,
 * assurance assignments, agreement rows, payout bindings or committed hashes.
 */
import { z } from "zod";
import type { IntakeFieldDef, IntakeIfUnknown } from "./fields.js";

export const CONTRACT_INTAKE_GROUPS = [
  "inputs",
  "acceptance",
  "failure",
  "handover",
  "charging",
] as const;
export type ContractIntakeGroup = (typeof CONTRACT_INTAKE_GROUPS)[number];

/** Same field contract as device intake, with its own groups and an explicit
 * next step for every unknown answer. Classification is descriptive metadata;
 * this registry does not authenticate an answer or grant an agent authority. */
export interface ContractIntakeFieldDef extends Omit<IntakeFieldDef, "group" | "ifUnknown"> {
  readonly group: ContractIntakeGroup;
  readonly ifUnknown: IntakeIfUnknown;
}

/** Resolve these answers from device intake, preserving its confirmation,
 * sensitivity and never-default rules. In particular, payout.destination is
 * only a set marker here; a designer must never copy the destination itself.
 * Evidence answers describe available signals, not verified outcomes. */
export const CONTRACT_INTAKE_REFERENCES = {
  device: [
    "device.description",
    "device.vendor",
    "device.model",
    "device.firmware",
    "device.adapterType",
    "capability.type",
  ],
  limits: [
    "capability.parameters",
    "safety.supervision",
    "safety.estop",
    "safety.hazards",
    "safety.limits",
    "safety.commandRate",
  ],
  evidence: [
    "evidence.executorDeviceId",
    "evidence.observerDeviceIds",
    "evidence.executionMode",
    "evidence.camera",
    "evidence.operatorPresence",
    "evidence.approver",
    "evidence.controllerRunLog",
    "evidence.instrumentSignsOutput",
    "evidence.referenceSample",
  ],
  materials: [
    "consumables.items",
    "consumables.restockedBy",
    "consumables.loadedMaterial",
    "calibration.lastDate",
    "calibration.procedureRef",
  ],
  timing: [
    "availability.schedule",
    "sla.acceptanceWindowSec",
    "sla.completionDeadlineSec",
  ],
  pricing: ["pricing.unitPrice", "pricing.minimum", "pricing.currency"],
  payout: ["payout.destination"],
} as const;

/** Suggestions expressible using existing fixed / capped per_use rules.
 * Per hour uses a counted machine-time measure, not the refused metered rule.
 * A fixed price per proof level describes separate offers chosen by the person;
 * it does not select a level or promise that a verifier can establish it.
 * Other methods remain free-text design requests for later, without rejection
 * or an assertion that they can already be compiled or settled.
 */
export const CONTRACT_CHARGING_METHODS = [
  "per-job",
  "per-unit-capped",
  "per-hour-capped",
  "fixed-per-proof-level",
] as const;

const text = z.string().min(1).refine((value) => value.trim().length > 0, "answer must not be blank");

export const CONTRACT_INTAKE_FIELDS: readonly ContractIntakeFieldDef[] = [
  {
    id: "contract.inputs.files",
    group: "inputs",
    class: "A",
    question: "Which input files and formats does the machine or adapter accept, which are required, and what upload or file-size constraints does it report?",
    why: "The agent can inspect the interface so a buyer supplies a runnable job package.",
    fills: [{ artifact: "contractDesign", path: "inputs.files" }],
    requiredFor: ["publish"],
    ifUnknown: { research: "find-remote-interface" },
    valueSchema: text,
  },
  {
    id: "contract.inputs.preparation",
    group: "inputs",
    class: "B",
    question: "What file or sample preparation does the manufacturer's documentation require before submission, and where is that documented?",
    why: "Preparation instructions complement capability.parameters and safety.limits without replacing their confirmed ranges.",
    fills: [{ artifact: "contractDesign", path: "inputs.preparation" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { research: "find-io-ranges" },
    valueSchema: text,
  },
  {
    id: "contract.inputs.execution",
    group: "inputs",
    class: "A",
    question: "How does the adapter submit files and settings, start a job, report progress and completion, and support pause or cancellation?",
    why: "An explicit execution sequence lets the kernel run work using capability.parameters and the existing safety envelope.",
    fills: [{ artifact: "contractDesign", path: "inputs.execution" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { research: "find-remote-interface" },
    valueSchema: text,
  },
  {
    id: "contract.inputs.queue",
    group: "inputs",
    class: "A",
    question: "What queue state, ordering, concurrency and busy-device behavior can the adapter report or control?",
    why: "Machine queue behavior complements availability.schedule so the design can anticipate contention.",
    fills: [{ artifact: "contractDesign", path: "inputs.queue" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { research: "find-remote-interface" },
    valueSchema: text,
  },
  {
    id: "contract.inputs.runtime",
    group: "inputs",
    class: "A",
    question: "What run-time estimates and their uncertainty can the machine or adapter report before starting, and how are they obtained?",
    why: "Reported estimates help plan work; sla.acceptanceWindowSec and sla.completionDeadlineSec still hold the person's timing commitments.",
    fills: [{ artifact: "contractDesign", path: "inputs.runtime" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { check: "Inspect the machine or adapter's estimate output. If it cannot estimate a run, record that limitation rather than inventing a duration." },
    valueSchema: text,
  },
  {
    id: "contract.inputs.buyerResponsibilities",
    group: "inputs",
    class: "C",
    question: "What must the buyer supply or prepare beyond the detected file and setting requirements, and which missing-input checks must stop submission for a person to resolve?",
    why: "Clear buyer responsibilities prevent autonomous work from starting with incomplete inputs; reuse consumables and calibration answers for the site's responsibilities.",
    fills: [{ artifact: "contractDesign", path: "inputs.buyerResponsibilities" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { check: "Decide what you require from a buyer and which omissions need your review before a job can start." },
    valueSchema: text,
  },
  {
    id: "contract.acceptance.criteria",
    group: "acceptance",
    class: "C",
    question: "What deliverables, quantities, tolerances, units and comparison criteria would count as a pass for this work?",
    why: "These are proposed acceptance requirements, never a claim that a result passed or was verified.",
    fills: [{ artifact: "contractDesign", path: "acceptance.criteria" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { check: "Decide the observable conditions a buyer should receive and the tolerances you can commit to before accepting work." },
    valueSchema: text,
  },
  {
    id: "contract.acceptance.reviewProcess",
    group: "acceptance",
    class: "C",
    question: "How should the proposed acceptance checks use the existing evidence sources, and when must evidence.approver review an unclear or disputed result?",
    why: "Reuse evidence.approver for who decides and the evidence fields for available signals; intake never declares a result verified or assigns a proof level.",
    fills: [{ artifact: "contractDesign", path: "acceptance.reviewProcess" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { check: "Decide the review and escalation process with the approver already recorded in evidence.approver; leave acceptance unresolved until that decision is made." },
    valueSchema: text,
  },
  {
    id: "contract.failure.retry",
    group: "failure",
    class: "C",
    question: "After which failures may work be retried, how many attempts are allowed, who authorizes them, and who bears retry costs?",
    why: "Only the person can agree to retries and their financial consequences.",
    fills: [{ artifact: "contractDesign", path: "failure.retry" }],
    requiredFor: ["accept-jobs"],
    neverDefault: true,
    ifUnknown: { check: "Decide the retry conditions, attempt limit, authorization and responsibility for costs yourself; leave this unresolved until you decide." },
    valueSchema: text,
  },
  {
    id: "contract.failure.refund",
    group: "failure",
    class: "C",
    question: "Under what failure or cancellation conditions should a refund be due, and how should its scope and approval be decided?",
    why: "Refund obligations need the person's explicit agreement and are never inferred by the agent.",
    fills: [{ artifact: "contractDesign", path: "failure.refund" }],
    requiredFor: ["accept-jobs"],
    neverDefault: true,
    ifUnknown: { check: "Decide which failures or cancellations warrant a refund and the approval process yourself; leave the term unresolved until you decide." },
    valueSchema: text,
  },
  {
    id: "contract.failure.partialPayment",
    group: "failure",
    class: "C",
    question: "If only part of the work is acceptable, what may be delivered and paid for, and who must approve that partial settlement?",
    why: "Partial delivery and payment are negotiated terms, not an agent's judgment of completion.",
    fills: [{ artifact: "contractDesign", path: "failure.partialPayment" }],
    requiredFor: ["accept-jobs"],
    neverDefault: true,
    ifUnknown: { check: "Decide whether to allow partial delivery and payment, its conditions and approval yourself; leave this unresolved until you decide." },
    valueSchema: text,
  },
  {
    id: "contract.failure.spoiledMaterial",
    group: "failure",
    class: "C",
    question: "Who bears the cost of spoiled material or damaged buyer inputs, and what replacement, return or disposal terms apply?",
    why: "Material loss needs explicit responsibility beyond the existing consumables inventory and restocking facts.",
    fills: [{ artifact: "contractDesign", path: "failure.spoiledMaterial" }],
    requiredFor: ["accept-jobs"],
    neverDefault: true,
    ifUnknown: { check: "Decide responsibility for spoiled material, damaged inputs and their disposition yourself; leave these terms unresolved until you decide." },
    valueSchema: text,
  },
  {
    id: "contract.handover.outputs",
    group: "handover",
    class: "A",
    question: "Which result files and formats does the machine or adapter produce, where can the kernel retrieve them, and how are they linked to a job?",
    why: "Discoverable outputs let the kernel prepare a hand-over without mistaking a file's existence for verified success.",
    fills: [{ artifact: "contractDesign", path: "handover.outputs" }],
    requiredFor: ["publish"],
    ifUnknown: { research: "find-remote-interface" },
    valueSchema: text,
  },
  {
    id: "contract.handover.delivery",
    group: "handover",
    class: "C",
    question: "Should results be handed over by upload, shipping, pickup or another method, and what packaging, access and receipt conditions apply?",
    why: "The person chooses the delivery commitment for digital and physical results.",
    fills: [{ artifact: "contractDesign", path: "handover.delivery" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { check: "Decide how you can deliver this work and what the buyer must do to receive it before accepting jobs." },
    valueSchema: text,
  },
  {
    id: "contract.handover.responsibility",
    group: "handover",
    class: "C",
    question: "Which party arranges hand-over, when does responsibility transfer, and how should storage, retention or an uncollected result be handled?",
    why: "Explicit custody and retention terms prevent the job from depending on an unstated final human step.",
    fills: [{ artifact: "contractDesign", path: "handover.responsibility" }],
    requiredFor: ["accept-jobs"],
    ifUnknown: { check: "Decide the hand-over responsibilities, transfer point and retention terms with the buyer; leave unresolved obligations for your decision." },
    valueSchema: text,
  },
  {
    id: "contract.charging.model",
    group: "charging",
    class: "C",
    question: "How do you want to charge: per job, per unit with a cap, per hour of machine time with a cap, a fixed price per proof level you choose to offer, or any other way? Describe any other way as free text; it will be recorded for later design.",
    why: "Only you choose payment terms. Reuse pricing.unitPrice, pricing.minimum, pricing.currency and payout.destination; accepting a design request does not promise settlement support.",
    fills: [{ artifact: "contractDesign", path: "charging.model" }],
    requiredFor: ["publish"],
    neverDefault: true,
    ifUnknown: { check: "Decide how you want to charge yourself, including any other method you prefer; leave the choice unresolved until you decide." },
    valueSchema: z.union([
      z.object({ method: z.enum(CONTRACT_CHARGING_METHODS), notes: text.optional() }).strict(),
      z.object({ method: z.literal("other"), description: text }).strict(),
    ]),
  },
  {
    id: "contract.charging.measurementAndCap",
    group: "charging",
    class: "C",
    question: "For a per-unit or per-hour offer, which counted unit or machine-time measure, count source and maximum charge cap do you agree to? Reuse evidence.controllerRunLog or the existing inspection evidence where applicable.",
    why: "Existing capped per_use rules need an agreed measure and cap; hourly work needs a trusted run log, and this question does not create a metered rule.",
    fills: [{ artifact: "contractDesign", path: "charging.measurementAndCap" }],
    requiredFor: ["optional"],
    neverDefault: true,
    ifUnknown: { check: "Decide the measured unit, acceptable count source and charge cap yourself if you choose a counted offer; leave them unresolved until you decide." },
    valueSchema: text,
  },
  {
    id: "contract.charging.proofLevelTerms",
    group: "charging",
    class: "C",
    question: "If you want fixed-price offers for different proof levels, what additional terms should a later design record for each level you personally choose to offer? Reuse the pricing fields for prices and currency.",
    why: "The person controls these terms. The agent must never choose a proof level, claim verification or turn a price into evidence readiness.",
    fills: [{ artifact: "contractDesign", path: "charging.proofLevelTerms" }],
    requiredFor: ["optional"],
    neverDefault: true,
    ifUnknown: { check: "Decide yourself whether you want proof-level-specific fixed-price offers and their additional terms; leave the choice unresolved until you decide." },
    valueSchema: text,
  },
];
