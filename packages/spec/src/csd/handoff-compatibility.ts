/** Pure, per-edge physical handoff checks. Time and signature verification are supplied as data. */
import { z } from "zod";
import { canonicalize, canonicalSnapshot } from "../util/canonical.js";
import { PredicateSchema, QuantitySchema, type Predicate, type Quantity } from "./composition.js";
import { evaluateEligibility, type EligibilityResult, type PredicateFacts } from "./predicate-eligibility.js";

export const HANDOFF_REASON_CODES = Object.freeze([
  "ack-before-release",
  "bound-uncertainty-unsupported",
  "conflicting-records",
  "container-not-accepted",
  "custodian-not-allowed",
  "custody-after-ack",
  "custody-before-release",
  "custody-empty",
  "custody-end-mismatch",
  "custody-gap",
  "custody-out-of-order",
  "custody-outside-window",
  "custody-start-mismatch",
  "damaged",
  "discrepancy",
  "endpoint-mismatch",
  "evidence-missing",
  "fact-missing",
  "invalid-fact",
  "invalid-predicate",
  "invalid-range",
  "invalid-record",
  "invalid-requirement",
  "item-ids-mismatch",
  "job-mismatch",
  "lost",
  "outside-bounds",
  "predicate-kind-unsupported",
  "receiver-ack-missing",
  "receiver-ack-outside-window",
  "record-missing",
  "sender-release-missing",
  "sender-release-outside-window",
  "signature-invalid",
  "substitute-accepted",
  "transit-too-long",
  "uncertainty-overlaps-bound",
  "uncertainty-overlaps-bound-no-repeat",
  "unit-incompatible",
  "value-mismatch",
  "value-type-mismatch",
  "wrong-part",
] as const);

export type HandoffReason = (typeof HANDOFF_REASON_CODES)[number];

export interface HandoffRequirement {
  jobId: string;
  edgeId: string;
  sourceNodeId: string;
  destinationNodeId: string;
  semanticType: string;
  expectedItemIds?: string[];
  allowedSubstitutes?: string[];
  quantity: { minimum: Quantity; maximum: Quantity };
  repeatAllowed: boolean;
  acceptedContainers: string[];
  /** Inclusive integer epoch seconds. */
  window: { notBefore: number; notAfter: number };
  maxTransitSeconds?: number;
  senderId: string;
  receiverId: string;
  /** Intermediate custodians; the sender and receiver are always permitted. */
  allowedCustodians: string[];
  receivingPrerequisites: Predicate[];
  requiredEvidence: string[];
}

interface HandoffSignature {
  signerId: string;
  at: number;
  signature: string;
}

export interface HandoffRecord {
  jobId: string;
  edgeId: string;
  sourceNodeId: string;
  destinationNodeId: string;
  semanticType: string;
  itemIds: string[];
  quantity: Quantity;
  container: string;
  stateFacts: PredicateFacts;
  custody: { from: string; to: string; at: number }[];
  status: "delivered" | "lost" | "damaged";
  /** Observed evidence-kind labels, checked against requiredEvidence. */
  observations: string[];
  discrepancy: boolean;
  senderRelease?: HandoffSignature;
  receiverAck?: HandoffSignature;
}

export interface HandoffEdgeResult {
  edgeId: string;
  destinationNodeId: string;
  decision: "advance" | "pending" | "blocked";
  reasons: HandoffReason[];
  remedy?: "repeat-measurement";
}

export interface HandoffEvaluation {
  edges: HandoffEdgeResult[];
  readyNodes: string[];
  blockedNodes: string[];
}

type SignatureVerifier = (signerId: string, message: string, signature: string) => boolean;

const TimeSchema = z.number().int().safe();
const SignatureSchema = z.object({ signerId: z.string(), at: TimeSchema, signature: z.string() });
const FactSchema = z.object({
  quantity: QuantitySchema.optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  evidence: z.array(z.string()).optional(),
}).strict();
const RequirementSchema: z.ZodType<HandoffRequirement> = z.object({
  jobId: z.string(),
  edgeId: z.string(),
  sourceNodeId: z.string(),
  destinationNodeId: z.string(),
  semanticType: z.string(),
  expectedItemIds: z.array(z.string()).optional(),
  allowedSubstitutes: z.array(z.string()).optional(),
  quantity: z.object({ minimum: QuantitySchema, maximum: QuantitySchema }),
  repeatAllowed: z.boolean(),
  acceptedContainers: z.array(z.string()),
  window: z.object({ notBefore: TimeSchema, notAfter: TimeSchema })
    .refine(({ notBefore, notAfter }) => notBefore <= notAfter),
  maxTransitSeconds: TimeSchema.optional(),
  senderId: z.string(),
  receiverId: z.string(),
  allowedCustodians: z.array(z.string()),
  receivingPrerequisites: z.array(PredicateSchema),
  requiredEvidence: z.array(z.string()),
});
const RecordSchema: z.ZodType<HandoffRecord> = z.object({
  jobId: z.string(),
  edgeId: z.string(),
  sourceNodeId: z.string(),
  destinationNodeId: z.string(),
  semanticType: z.string(),
  itemIds: z.array(z.string()),
  quantity: QuantitySchema,
  container: z.string(),
  stateFacts: z.record(FactSchema),
  custody: z.array(z.object({ from: z.string(), to: z.string(), at: TimeSchema })),
  status: z.enum(["delivered", "lost", "damaged"]),
  observations: z.array(z.string()),
  discrepancy: z.boolean(),
  senderRelease: SignatureSchema.optional(),
  receiverAck: SignatureSchema.optional(),
});

const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

function sameItems(expected: string[], actual: string[]): boolean {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return expectedSet.size === actualSet.size && [...expectedSet].every((id) => actualSet.has(id));
}

/** Read routing data without invoking accessors on malformed input. */
function ownString(input: unknown, key: string): string | undefined {
  try {
    if (input === null || typeof input !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "string"
      ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/** The sender can release an item before any delivery facts or receiver statement exist. */
function releaseMessage(record: HandoffRecord, release: HandoffSignature): string {
  const { jobId, edgeId, sourceNodeId, destinationNodeId, semanticType, itemIds, quantity, container } = record;
  const { signerId, at } = release;
  return "pcc.handoff.release.v1\n" + canonicalize({
    jobId, edgeId, sourceNodeId, destinationNodeId, semanticType, itemIds, quantity, container, signerId, at,
  });
}

/** The receiver signs the delivered record and countersigns the sender's signature value. */
function receiptMessage(record: HandoffRecord, release: HandoffSignature, ack: HandoffSignature): string {
  const { senderRelease, receiverAck, ...content } = record;
  return "pcc.handoff.receipt.v1\n" + canonicalize({
    ...content,
    senderRelease: { signerId: release.signerId, at: release.at, signature: release.signature },
    receiverAck: { signerId: ack.signerId, at: ack.at },
  });
}

function evaluateEdge(
  requirement: HandoffRequirement, candidates: unknown[], verifySignature: SignatureVerifier,
): HandoffEdgeResult {
  const edge: HandoffEdgeResult = {
    edgeId: requirement.edgeId, destinationNodeId: requirement.destinationNodeId, decision: "advance", reasons: [],
  };
  if (candidates.length === 0) return { ...edge, decision: "pending", reasons: ["record-missing"] };
  const records: HandoffRecord[] = [];
  try {
    for (const candidate of candidates) {
      // Evaluate only the plain data that the signature messages will serialize.
      const snapshot = canonicalSnapshot<HandoffRecord>(candidate).value;
      if (!RecordSchema.safeParse(snapshot).success || snapshot.edgeId !== requirement.edgeId) {
        return { ...edge, decision: "blocked", reasons: ["invalid-record"] };
      }
      records.push(snapshot);
    }
  } catch {
    return { ...edge, decision: "blocked", reasons: ["invalid-record"] };
  }
  if (records.length > 1) return { ...edge, decision: "blocked", reasons: ["conflicting-records"] };

  const [record] = records;
  const reasons = new Set<HandoffReason>();
  const issue = (reason: HandoffReason, decision: "pending" | "blocked") => {
    reasons.add(reason);
    if (decision === "blocked" || edge.decision === "advance") edge.decision = decision;
  };
  const eligibility = (evaluation: EligibilityResult, quantity = false) => {
    for (const result of evaluation.results) {
      if (result.status === "satisfied") continue;
      const decision = result.status === "contradicted" || (quantity && result.reason === "unit-incompatible")
        ? "blocked" : "pending";
      if (result.reason !== "within-bounds") issue(result.reason, decision);
      if (result.remedy !== undefined) edge.remedy = result.remedy;
    }
  };

  if (record.jobId !== requirement.jobId) issue("job-mismatch", "blocked");
  if (record.sourceNodeId !== requirement.sourceNodeId || record.destinationNodeId !== requirement.destinationNodeId) {
    issue("endpoint-mismatch", "blocked");
  }
  if (record.semanticType !== requirement.semanticType) {
    if (requirement.allowedSubstitutes?.includes(record.semanticType)) reasons.add("substitute-accepted");
    else issue("wrong-part", "blocked");
  }
  if (requirement.expectedItemIds !== undefined && !sameItems(requirement.expectedItemIds, record.itemIds)) {
    issue("item-ids-mismatch", "blocked");
  }
  if (!requirement.acceptedContainers.includes(record.container)) issue("container-not-accepted", "blocked");

  const options = { repeatAllowed: requirement.repeatAllowed };
  eligibility(evaluateEligibility([{
    kind: "within-range",
    value: { kind: "literal", quantity: record.quantity },
    minimum: { kind: "literal", quantity: requirement.quantity.minimum },
    maximum: { kind: "literal", quantity: requirement.quantity.maximum },
  }], {}, options), true);
  eligibility(evaluateEligibility(requirement.receivingPrerequisites, record.stateFacts, options));
  if (requirement.requiredEvidence.some((kind) => !record.observations.includes(kind))) issue("evidence-missing", "pending");

  const { senderRelease, receiverAck } = record;
  const outsideWindow = (at: number) => at < requirement.window.notBefore || at > requirement.window.notAfter;
  if (record.custody.length === 0) {
    issue("custody-empty", "blocked");
  } else {
    if (record.custody[0].from !== requirement.senderId) issue("custody-start-mismatch", "blocked");
    if (record.custody[record.custody.length - 1].to !== requirement.receiverId) issue("custody-end-mismatch", "blocked");
    const permitted = new Set([requirement.senderId, requirement.receiverId, ...requirement.allowedCustodians]);
    record.custody.forEach((transfer, index) => {
      if (index > 0 && record.custody[index - 1].to !== transfer.from) issue("custody-gap", "blocked");
      if (index > 0 && record.custody[index - 1].at > transfer.at) issue("custody-out-of-order", "blocked");
      if (outsideWindow(transfer.at)) issue("custody-outside-window", "blocked");
      if (!permitted.has(transfer.from) || !permitted.has(transfer.to)) issue("custodian-not-allowed", "blocked");
    });
    if (senderRelease !== undefined && record.custody[0].at < senderRelease.at) issue("custody-before-release", "blocked");
    if (receiverAck !== undefined && record.custody[record.custody.length - 1].at > receiverAck.at) {
      issue("custody-after-ack", "blocked");
    }
  }
  if (record.status === "lost" || record.status === "damaged") issue(record.status, "blocked");
  if (record.discrepancy) issue("discrepancy", "blocked");

  if (senderRelease === undefined) issue("sender-release-missing", "pending");
  else if (outsideWindow(senderRelease.at)) issue("sender-release-outside-window", "blocked");
  if (receiverAck === undefined) issue("receiver-ack-missing", "pending");
  else if (outsideWindow(receiverAck.at)) issue("receiver-ack-outside-window", "blocked");
  if (senderRelease !== undefined && receiverAck !== undefined) {
    if (receiverAck.at < senderRelease.at) issue("ack-before-release", "blocked");
    if (requirement.maxTransitSeconds !== undefined && receiverAck.at - senderRelease.at > requirement.maxTransitSeconds) {
      issue("transit-too-long", "blocked");
    }
  }

  for (const [signature, expectedSigner, message] of [
    [senderRelease, requirement.senderId, () => releaseMessage(record, senderRelease!)],
    [receiverAck, requirement.receiverId, () => {
      if (senderRelease === undefined) throw new Error("a receipt requires a release");
      return receiptMessage(record, senderRelease, receiverAck!);
    }],
  ] as const) {
    if (signature === undefined) continue;
    let valid = false;
    try { valid = verifySignature(signature.signerId, message(), signature.signature) === true; }
    catch { /* Serialization or verifier failure invalidates only this edge's signature. */ }
    if (!valid || signature.signerId !== expectedSigner) issue("signature-invalid", "blocked");
  }

  edge.reasons = [...reasons].sort();
  return edge;
}

function evaluateRequirement(
  input: unknown, byEdge: Map<string, unknown[]>, verifySignature: SignatureVerifier,
): HandoffEdgeResult {
  const invalid: HandoffEdgeResult = {
    edgeId: ownString(input, "edgeId") ?? "",
    destinationNodeId: ownString(input, "destinationNodeId") ?? "",
    decision: "blocked", reasons: ["invalid-requirement"],
  };
  let requirement: HandoffRequirement;
  try {
    requirement = canonicalSnapshot<HandoffRequirement>(input).value;
    if (!RequirementSchema.safeParse(requirement).success) return invalid;
  } catch {
    return invalid;
  }
  try {
    return evaluateEdge(requirement, byEdge.get(requirement.edgeId) ?? [], verifySignature);
  } catch {
    // No malformed edge may prevent unrelated destinations from being evaluated.
    return {
      edgeId: requirement.edgeId, destinationNodeId: requirement.destinationNodeId,
      decision: "blocked", reasons: ["invalid-record"],
    };
  }
}

/** Evaluate edges independently; a destination starts only after all its inbound handoffs advance. */
export function evaluateHandoffs(
  requirements: HandoffRequirement[], records: HandoffRecord[], verifySignature: SignatureVerifier,
): HandoffEvaluation {
  const byEdge = new Map<string, unknown[]>();
  for (const record of records) {
    const edgeId = ownString(record, "edgeId");
    if (edgeId === undefined) continue;
    const group = byEdge.get(edgeId) ?? [];
    group.push(record);
    byEdge.set(edgeId, group);
  }
  const edges = Array.from(requirements, (requirement) => evaluateRequirement(requirement, byEdge, verifySignature))
    .sort((left, right) => compareText(left.edgeId, right.edgeId)
      || compareText(left.destinationNodeId, right.destinationNodeId));

  const inbound = new Map<string, HandoffEdgeResult[]>();
  for (const edge of edges) {
    const group = inbound.get(edge.destinationNodeId) ?? [];
    group.push(edge);
    inbound.set(edge.destinationNodeId, group);
  }
  const readyNodes: string[] = [];
  const blockedNodes: string[] = [];
  for (const [node, group] of inbound) {
    if (group.every((edge) => edge.decision === "advance")) readyNodes.push(node);
    if (group.some((edge) => edge.decision === "blocked")) blockedNodes.push(node);
  }
  return { edges, readyNodes: readyNodes.sort(), blockedNodes: blockedNodes.sort() };
}
