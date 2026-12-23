/** Pure, per-edge physical handoff checks. Time and signature verification are supplied as data. */
import { canonicalize } from "../util/canonical.js";
import type { Predicate, Quantity } from "./composition.js";
import { evaluateEligibility, type EligibilityResult, type PredicateFacts } from "./predicate-eligibility.js";

export const HANDOFF_REASON_CODES = Object.freeze([
  "ack-before-release",
  "bound-uncertainty-unsupported",
  "conflicting-records",
  "container-not-accepted",
  "custodian-not-allowed",
  "custody-empty",
  "custody-end-mismatch",
  "custody-gap",
  "custody-start-mismatch",
  "damaged",
  "discrepancy",
  "endpoint-mismatch",
  "evidence-missing",
  "fact-missing",
  "invalid-fact",
  "invalid-predicate",
  "invalid-range",
  "item-ids-mismatch",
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

const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

function sameItems(expected: string[], actual: string[]): boolean {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  return expectedSet.size === actualSet.size && [...expectedSet].every((id) => actualSet.has(id));
}

function withoutSignature({ signature: _signature, ...statement }: HandoffSignature): Omit<HandoffSignature, "signature"> {
  return statement;
}

/** Both parties sign the same record, retaining signer IDs and times but neither signature value. */
function signatureMessage(record: HandoffRecord): string {
  const { senderRelease, receiverAck, ...content } = record;
  return "pcc.handoff.v1\n" + canonicalize({
    ...content,
    ...(senderRelease === undefined ? {} : { senderRelease: withoutSignature(senderRelease) }),
    ...(receiverAck === undefined ? {} : { receiverAck: withoutSignature(receiverAck) }),
  });
}

function evaluateEdge(
  requirement: HandoffRequirement, records: HandoffRecord[], verifySignature: SignatureVerifier,
): HandoffEdgeResult {
  const edge: HandoffEdgeResult = {
    edgeId: requirement.edgeId, destinationNodeId: requirement.destinationNodeId, decision: "advance", reasons: [],
  };
  if (records.length === 0) return { ...edge, decision: "pending", reasons: ["record-missing"] };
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

  if (record.custody.length === 0) {
    issue("custody-empty", "blocked");
  } else {
    if (record.custody[0].from !== requirement.senderId) issue("custody-start-mismatch", "blocked");
    if (record.custody[record.custody.length - 1].to !== requirement.receiverId) issue("custody-end-mismatch", "blocked");
    const permitted = new Set([requirement.senderId, requirement.receiverId, ...requirement.allowedCustodians]);
    record.custody.forEach((transfer, index) => {
      if (index > 0 && record.custody[index - 1].to !== transfer.from) issue("custody-gap", "blocked");
      if (!permitted.has(transfer.from) || !permitted.has(transfer.to)) issue("custodian-not-allowed", "blocked");
    });
  }
  if (record.status === "lost" || record.status === "damaged") issue(record.status, "blocked");
  if (record.discrepancy) issue("discrepancy", "blocked");

  const { senderRelease, receiverAck } = record;
  const outsideWindow = (at: number) => !Number.isSafeInteger(at)
    || at < requirement.window.notBefore || at > requirement.window.notAfter;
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

  if (senderRelease !== undefined || receiverAck !== undefined) {
    let message: string | undefined;
    try { message = signatureMessage(record); }
    catch { issue("signature-invalid", "blocked"); }
    for (const [signature, expectedSigner] of [
      [senderRelease, requirement.senderId], [receiverAck, requirement.receiverId],
    ] as const) {
      if (signature === undefined) continue;
      let valid = false;
      if (message !== undefined) {
        try { valid = verifySignature(signature.signerId, message, signature.signature) === true; }
        catch { /* A failed verifier is an invalid signature, independently of the other party. */ }
      }
      if (!valid || signature.signerId !== expectedSigner) issue("signature-invalid", "blocked");
    }
  }

  edge.reasons = [...reasons].sort();
  return edge;
}

/** Evaluate edges independently; a destination starts only after all its inbound handoffs advance. */
export function evaluateHandoffs(
  requirements: HandoffRequirement[], records: HandoffRecord[], verifySignature: SignatureVerifier,
): HandoffEvaluation {
  const knownEdges = new Set(requirements.map((requirement) => requirement.edgeId));
  const byEdge = new Map<string, HandoffRecord[]>();
  for (const record of records) {
    if (!knownEdges.has(record.edgeId)) continue;
    const group = byEdge.get(record.edgeId) ?? [];
    group.push(record);
    byEdge.set(record.edgeId, group);
  }
  const edges = [...requirements].sort((left, right) => compareText(left.edgeId, right.edgeId)
    || compareText(left.destinationNodeId, right.destinationNodeId))
    .map((requirement) => evaluateEdge(requirement, byEdge.get(requirement.edgeId) ?? [], verifySignature));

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
