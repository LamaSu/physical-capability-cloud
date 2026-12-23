import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalize } from "../util/canonical.js";
import type { Predicate } from "./composition.js";
import {
  evaluateHandoffs,
  HANDOFF_REASON_CODES,
  type HandoffReason,
  type HandoffRecord,
  type HandoffRequirement,
} from "./handoff-compatibility.js";

const signature = (signerId: string, message: string): string =>
  "sig:" + signerId + ":" + createHash("sha256").update(message).digest("hex");
const validVerifier = (signerId: string, message: string, value: string): boolean =>
  value === signature(signerId, message);

function releaseMessage(value: HandoffRecord): string {
  const release = value.senderRelease!;
  return "pcc.handoff.release.v1\n" + canonicalize({
    jobId: value.jobId, edgeId: value.edgeId, sourceNodeId: value.sourceNodeId,
    destinationNodeId: value.destinationNodeId, semanticType: value.semanticType,
    itemIds: value.itemIds, quantity: value.quantity, container: value.container,
    signerId: release.signerId, at: release.at,
  });
}

function receiptMessage(value: HandoffRecord): string {
  const { senderRelease, receiverAck, ...content } = value;
  return "pcc.handoff.receipt.v1\n" + canonicalize({
    ...content,
    ...(senderRelease === undefined ? {} : { senderRelease: {
      signerId: senderRelease.signerId, at: senderRelease.at, signature: senderRelease.signature,
    } }),
    ...(receiverAck === undefined ? {} : { receiverAck: {
      signerId: receiverAck.signerId, at: receiverAck.at,
    } }),
  });
}
const condition: Predicate = {
  kind: "equals",
  left: { kind: "ref", ref: { kind: "fact", id: "condition" } },
  right: { kind: "literal", value: "clean" },
};

function requirement(patch: Partial<HandoffRequirement> = {}): HandoffRequirement {
  return {
    jobId: "job-a", edgeId: "edge", sourceNodeId: "source", destinationNodeId: "destination",
    semanticType: "part:widget", expectedItemIds: ["serial-a", "serial-b"],
    allowedSubstitutes: ["part:replacement"],
    quantity: { minimum: { value: 19.95, unit: "mm" }, maximum: { value: 20.05, unit: "mm" } },
    repeatAllowed: true, acceptedContainers: ["sealed-box"],
    window: { notBefore: 1000, notAfter: 1100 }, maxTransitSeconds: 100,
    senderId: "sender", receiverId: "receiver", allowedCustodians: ["courier"],
    receivingPrerequisites: [structuredClone(condition)], requiredEvidence: ["inspection", "photo"],
    ...patch,
  };
}

function record(patch: Partial<HandoffRecord> = {}): HandoffRecord {
  const value: HandoffRecord = {
    jobId: "job-a", edgeId: "edge", sourceNodeId: "source", destinationNodeId: "destination",
    semanticType: "part:widget", itemIds: ["serial-a", "serial-b"],
    quantity: { value: 20, unit: "mm", uncertainty: 0.01 }, container: "sealed-box",
    stateFacts: { "fact:condition": { value: "clean" } },
    custody: [
      { from: "sender", to: "courier", at: 1000 },
      { from: "courier", to: "receiver", at: 1100 },
    ],
    status: "delivered", observations: ["inspection", "photo"], discrepancy: false,
    senderRelease: { signerId: "sender", at: 1000, signature: "sender-signature" },
    receiverAck: { signerId: "receiver", at: 1100, signature: "receiver-signature" },
    ...patch,
  };
  if (value.senderRelease !== undefined) {
    value.senderRelease = { ...value.senderRelease, signature: signature(value.senderRelease.signerId,
      releaseMessage({ ...value, custody: [], observations: [], stateFacts: {}, status: undefined,
        receiverAck: undefined } as unknown as HandoffRecord)) };
  }
  if (value.receiverAck !== undefined) {
    value.receiverAck = { ...value.receiverAck,
      signature: signature(value.receiverAck.signerId, receiptMessage(value)) };
  }
  return value;
}

function evaluate(
  requirementPatch: Partial<HandoffRequirement> = {}, recordPatch: Partial<HandoffRecord> = {},
  verifier: (signerId: string, message: string, signature: string) => boolean = validVerifier,
) {
  return evaluateHandoffs([requirement(requirementPatch)], [record(recordPatch)], verifier);
}

function expectReason(
  result: ReturnType<typeof evaluateHandoffs>, decision: "pending" | "blocked", reason: HandoffReason,
) {
  expect(result.edges).toHaveLength(1);
  expect(result.edges[0]).toMatchObject({ decision, reasons: expect.arrayContaining([reason]) });
  expect(result.edges[0].reasons.every((code) => HANDOFF_REASON_CODES.includes(code))).toBe(true);
  expect(result.readyNodes).toEqual([]);
  expect(result.blockedNodes).toEqual(decision === "blocked" ? ["destination"] : []);
}

function expectIsolated(
  targetRequirement: HandoffRequirement, targetRecord: HandoffRecord,
  decision: "advance" | "pending" | "blocked", reasons: HandoffReason[],
  verifier: typeof validVerifier = validVerifier,
) {
  const otherRequirement = requirement({ edgeId: "other-edge", destinationNodeId: "other-destination" });
  const otherRecord = record({ edgeId: "other-edge", destinationNodeId: "other-destination" });
  const unaffected = evaluateHandoffs([otherRequirement], [otherRecord], verifier);
  const result = evaluateHandoffs([targetRequirement, otherRequirement], [targetRecord, otherRecord], verifier);
  expect(result.edges).toHaveLength(2);
  const affected = result.edges.find((edge) => edge.edgeId === targetRequirement.edgeId)!;
  expect(affected).toMatchObject({ decision, reasons: expect.arrayContaining(reasons) });
  if (reasons.length === 0) expect(affected.reasons).toEqual([]);
  expect(affected.reasons.every((reason) => HANDOFF_REASON_CODES.includes(reason))).toBe(true);
  expect(result.edges.find((edge) => edge.edgeId === "other-edge")).toEqual(unaffected.edges[0]);
  expect(unaffected.edges[0]).toMatchObject({ decision: "advance", reasons: [] });
  expect(result.readyNodes).toEqual(decision === "advance"
    ? [affected.destinationNodeId, "other-destination"].sort() : ["other-destination"]);
  expect(result.blockedNodes).toEqual(decision === "blocked" ? [affected.destinationNodeId] : []);
  return result;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("physical handoff compatibility", () => {
  it("advances a valid edge and readies its destination", () => {
    expect(evaluate()).toEqual({
      edges: [{ edgeId: "edge", destinationNodeId: "destination", decision: "advance", reasons: [] }],
      readyNodes: ["destination"], blockedNodes: [],
    });
  });

  it("blocks the wrong semantic type", () => {
    expectReason(evaluate({}, { semanticType: "part:unrelated" }), "blocked", "wrong-part");
  });

  it("accepts a listed substitute and records that acceptance", () => {
    expect(evaluate({}, { semanticType: "part:replacement" })).toEqual({
      edges: [{ edgeId: "edge", destinationNodeId: "destination", decision: "advance", reasons: ["substitute-accepted"] }],
      readyNodes: ["destination"], blockedNodes: [],
    });
  });

  it("blocks an unlisted substitute", () => {
    expectReason(evaluate({ allowedSubstitutes: ["part:other"] }, { semanticType: "part:replacement" }),
      "blocked", "wrong-part");
  });

  it("blocks a serial mismatch", () => {
    expectReason(evaluate({}, { itemIds: ["serial-a", "serial-c"] }), "blocked", "item-ids-mismatch");
  });

  it("compares expected item IDs as sets, ignoring order and duplicates", () => {
    expect(evaluate({ expectedItemIds: ["serial-a", "serial-b", "serial-a"] }, {
      itemIds: ["serial-b", "serial-a", "serial-b"],
    }).edges[0].decision).toBe("advance");
  });

  it("does not constrain item IDs when none are expected", () => {
    expect(evaluate({ expectedItemIds: undefined }, { itemIds: ["another-serial"] }).readyNodes)
      .toEqual(["destination"]);
  });

  it.each(["sourceNodeId", "destinationNodeId"] as const)("blocks a mismatched %s", (endpoint) => {
    expectReason(evaluate({}, { [endpoint]: "wrong-node" }), "blocked", "endpoint-mismatch");
  });

  it("blocks an unacceptable container", () => {
    expectReason(evaluate({}, { container: "open-tray" }), "blocked", "container-not-accepted");
  });

  it.each([
    ["empty chain", [], "custody-empty"],
    ["wrong sender", [{ from: "courier", to: "receiver", at: 1000 }], "custody-start-mismatch"],
    ["wrong receiver", [{ from: "sender", to: "courier", at: 1000 }], "custody-end-mismatch"],
    ["gap", [
      { from: "sender", to: "courier", at: 1000 }, { from: "sender", to: "receiver", at: 1100 },
    ], "custody-gap"],
    ["unlisted custodian", [
      { from: "sender", to: "outsider", at: 1000 }, { from: "outsider", to: "receiver", at: 1100 },
    ], "custodian-not-allowed"],
  ] satisfies [string, HandoffRecord["custody"], HandoffReason][])("blocks custody with %s", (_name, custody, reason) => {
    expectReason(evaluate({}, { custody }), "blocked", reason);
  });

  it("permits sender and receiver without listing them as intermediate custodians", () => {
    expect(evaluate({ allowedCustodians: [] }, {
      custody: [{ from: "sender", to: "receiver", at: 1100 }],
    }).edges[0].decision).toBe("advance");
  });

  it.each(["lost", "damaged"] as const)("blocks a %s handoff", (status) => {
    expectReason(evaluate({}, { status }), "blocked", status);
  });

  it("blocks a discrepancy", () => {
    expectReason(evaluate({}, { discrepancy: true }), "blocked", "discrepancy");
  });

  it("blocks quantity in an incompatible dimension", () => {
    expectReason(evaluate({}, { quantity: { value: 20, unit: "kg" } }), "blocked", "unit-incompatible");
  });

  it("uses the shared evaluator's conversion for compatible quantity units", () => {
    expect(evaluate({}, { quantity: { value: 0.02, unit: "m", uncertainty: 0.00001 } }).readyNodes)
      .toEqual(["destination"]);
  });

  it("blocks quantity outside its tolerance", () => {
    expectReason(evaluate({}, { quantity: { value: 20.09, unit: "mm", uncertainty: 0.01 } }),
      "blocked", "outside-bounds");
  });

  it("leaves overlapping quantity uncertainty pending with a repeat-measurement remedy", () => {
    const result = evaluate({}, { quantity: { value: 20.04, unit: "mm", uncertainty: 0.02 } });
    expectReason(result, "pending", "uncertainty-overlaps-bound");
    expect(result.edges[0].remedy).toBe("repeat-measurement");
  });

  it("blocks overlapping uncertainty when repeat measurement is forbidden", () => {
    const result = evaluate({ repeatAllowed: false }, { quantity: { value: 20.04, unit: "mm", uncertainty: 0.02 } });
    expectReason(result, "blocked", "uncertainty-overlaps-bound-no-repeat");
    expect(result.edges[0].remedy).toBeUndefined();
  });

  it("blocks a contradicted receiving prerequisite", () => {
    expectReason(evaluate({}, { stateFacts: { "fact:condition": { value: "dirty" } } }),
      "blocked", "value-mismatch");
  });

  it("leaves a missing receiving fact pending", () => {
    expectReason(evaluate({}, { stateFacts: {} }), "pending", "fact-missing");
  });

  it("carries a receiving prerequisite's repeat-measurement remedy", () => {
    const prerequisite: Predicate = {
      kind: "within-range", value: { kind: "ref", ref: { kind: "fact", id: "bore" } },
      minimum: { kind: "literal", quantity: { value: 19.95, unit: "mm" } },
      maximum: { kind: "literal", quantity: { value: 20.05, unit: "mm" } },
    };
    const result = evaluate({ receivingPrerequisites: [prerequisite] }, {
      stateFacts: { "fact:bore": { quantity: { value: 20.04, unit: "mm", uncertainty: 0.02 } } },
    });
    expectReason(result, "pending", "uncertainty-overlaps-bound");
    expect(result.edges[0].remedy).toBe("repeat-measurement");
  });

  it("keeps a release without a receipt pending", () => {
    const verifier = vi.fn(validVerifier);
    expectReason(evaluate({}, { receiverAck: undefined }, verifier), "pending", "receiver-ack-missing");
    expect(verifier).toHaveBeenCalledTimes(1);
  });

  it("keeps an unsigned record pending for both signatures", () => {
    const verifier = vi.fn(validVerifier);
    const result = evaluate({}, { senderRelease: undefined, receiverAck: undefined }, verifier);
    expect(result.edges[0]).toMatchObject({
      decision: "pending", reasons: ["receiver-ack-missing", "sender-release-missing"],
    });
    expect(verifier).not.toHaveBeenCalled();
  });

  it("blocks a verifier returning false", () => {
    const verifier = vi.fn(() => false);
    expectReason(evaluate({}, {}, verifier), "blocked", "signature-invalid");
    expect(verifier).toHaveBeenCalledTimes(2);
  });

  it("treats a throwing verifier as invalid and still checks the other signature", () => {
    const verifier = vi.fn(() => { throw new Error("verification failed"); });
    expectReason(evaluate({}, {}, verifier), "blocked", "signature-invalid");
    expect(verifier).toHaveBeenCalledTimes(2);
  });

  it.each(["senderRelease", "receiverAck"] as const)("blocks the wrong %s signer even when verified", (field) => {
    const verifier = vi.fn(validVerifier);
    const value = record({ [field]: { ...record()[field]!, signerId: "impostor" } });
    expectReason(evaluateHandoffs([requirement()], [value], verifier), "blocked", "signature-invalid");
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(verifier).toHaveBeenCalledWith("impostor", expect.any(String), value[field]!.signature);
  });

  it("verifies distinct canonical release and receipt statements with their own domains", () => {
    const verifier = vi.fn(validVerifier);
    const value = record();
    const expectedRelease = 'pcc.handoff.release.v1\n{"at":1000,"container":"sealed-box","destinationNodeId":"destination","edgeId":"edge","itemIds":["serial-a","serial-b"],"jobId":"job-a","quantity":{"uncertainty":0.01,"unit":"mm","value":20},"semanticType":"part:widget","signerId":"sender","sourceNodeId":"source"}';
    const expectedReceipt = "pcc.handoff.receipt.v1\n" + canonicalize({
      jobId: "job-a", edgeId: "edge", sourceNodeId: "source", destinationNodeId: "destination",
      semanticType: "part:widget", itemIds: ["serial-a", "serial-b"],
      quantity: { value: 20, unit: "mm", uncertainty: 0.01 }, container: "sealed-box",
      stateFacts: { "fact:condition": { value: "clean" } },
      custody: [{ from: "sender", to: "courier", at: 1000 }, { from: "courier", to: "receiver", at: 1100 }],
      status: "delivered", observations: ["inspection", "photo"], discrepancy: false,
      senderRelease: { signerId: "sender", at: 1000, signature: signature("sender", expectedRelease) },
      receiverAck: { signerId: "receiver", at: 1100 },
    });
    expectIsolated(requirement(), value, "advance", [], verifier);
    expect(verifier).toHaveBeenCalledWith("sender", expectedRelease, signature("sender", expectedRelease));
    expect(verifier).toHaveBeenCalledWith("receiver", expectedReceipt, signature("receiver", expectedReceipt));
    expect(expectedRelease).not.toBe(expectedReceipt);
  });

  it("includes the window boundaries and maximum transit duration", () => {
    const result = evaluate({}, {
      senderRelease: { signerId: "sender", at: 1000, signature: "start" },
      receiverAck: { signerId: "receiver", at: 1100, signature: "end" },
    });
    expect(result.readyNodes).toEqual(["destination"]);
    expect(result.edges[0].reasons).toEqual([]);
  });

  it.each([
    ["senderRelease", 999, "sender-release-outside-window"],
    ["senderRelease", 1101, "sender-release-outside-window"],
    ["receiverAck", 999, "receiver-ack-outside-window"],
    ["receiverAck", 1101, "receiver-ack-outside-window"],
  ] satisfies [("senderRelease" | "receiverAck"), number, HandoffReason][])(
    "blocks %s at %s outside the window", (field, at, reason) => {
      expectReason(evaluate({}, { [field]: { ...record()[field]!, at } }), "blocked", reason);
    },
  );

  it("blocks transit exceeding the maximum", () => {
    expectReason(evaluate({ maxTransitSeconds: 99 }), "blocked", "transit-too-long");
  });

  it("permits a duration without a maximum transit requirement", () => {
    expect(evaluate({ maxTransitSeconds: undefined }).readyNodes).toEqual(["destination"]);
  });

  it("blocks acknowledgment before release", () => {
    expectReason(evaluate({}, {
      senderRelease: { signerId: "sender", at: 1050, signature: "sender" },
      receiverAck: { signerId: "receiver", at: 1049, signature: "receiver" },
    }), "blocked", "ack-before-release");
  });

  it("keeps missing required evidence pending", () => {
    expectReason(evaluate({}, { observations: ["inspection"] }), "pending", "evidence-missing");
  });

  it("keeps an edge without a record pending", () => {
    const verifier = vi.fn(validVerifier);
    const result = evaluateHandoffs([requirement()], [], verifier);
    expectReason(result, "pending", "record-missing");
    expect(result.edges[0].reasons).toEqual(["record-missing"]);
    expect(verifier).not.toHaveBeenCalled();
  });

  it("ignores records for unknown edges", () => {
    const verifier = vi.fn(validVerifier);
    expect(evaluateHandoffs([requirement()], [record({ edgeId: "unknown", status: "lost" }), record()], verifier))
      .toEqual(evaluate());
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(evaluateHandoffs([], [record()], verifier)).toEqual({ edges: [], readyNodes: [], blockedNodes: [] });
  });

  it("blocks duplicate records even when they are identical", () => {
    const verifier = vi.fn(validVerifier);
    const result = evaluateHandoffs([requirement()], [record(), record()], verifier);
    expectReason(result, "blocked", "conflicting-records");
    expect(result.edges[0].reasons).toEqual(["conflicting-records"]);
    expect(verifier).not.toHaveBeenCalled();
  });

  it("leaves another destination ready when one edge blocks", () => {
    const otherRequirement = requirement({ edgeId: "other-edge", destinationNodeId: "other-destination" });
    const otherRecord = record({ edgeId: "other-edge", destinationNodeId: "other-destination" });
    const result = evaluateHandoffs([requirement(), otherRequirement], [record({ status: "lost" }), otherRecord], validVerifier);
    expect(result.readyNodes).toEqual(["other-destination"]);
    expect(result.blockedNodes).toEqual(["destination"]);
    expect(result.edges.find((edge) => edge.edgeId === "other-edge"))
      .toEqual(evaluateHandoffs([otherRequirement], [otherRecord], validVerifier).edges[0]);
  });

  it("does not ready a destination with one advanced and one pending inbound edge", () => {
    const result = evaluateHandoffs([
      requirement(), requirement({ edgeId: "other-edge", sourceNodeId: "other-source" }),
    ], [record(), record({ edgeId: "other-edge", sourceNodeId: "other-source", receiverAck: undefined })], validVerifier);
    expect(result.edges.map((edge) => edge.decision)).toEqual(["advance", "pending"]);
    expect(result.readyNodes).toEqual([]);
    expect(result.blockedNodes).toEqual([]);
  });

  it("lists a destination as blocked when any inbound edge blocks", () => {
    const result = evaluateHandoffs([requirement(), requirement({ edgeId: "other-edge" })], [
      record({ receiverAck: undefined }), record({ edgeId: "other-edge", status: "damaged" }),
    ], validVerifier);
    expect(result.readyNodes).toEqual([]);
    expect(result.blockedNodes).toEqual(["destination"]);
  });

  it("keeps blockers dominant while deduplicating and sorting reasons", () => {
    const result = evaluate({}, {
      status: "damaged", discrepancy: true, observations: [], senderRelease: undefined,
      receiverAck: { signerId: "impostor", at: 1100, signature: "bad" },
    }, () => false);
    expect(result.edges[0]).toMatchObject({ decision: "blocked", reasons: [
      "damaged", "discrepancy", "evidence-missing", "sender-release-missing", "signature-invalid",
    ] });
    expect(result.readyNodes).toEqual([]);
    expect(result.blockedNodes).toEqual(["destination"]);
    expect(evaluate({}, {}, () => false).edges[0].reasons).toEqual(["signature-invalid"]);
  });

  it("returns identical output for shuffled requirements and records", () => {
    const requirements = [
      requirement({ edgeId: "c", destinationNodeId: "C" }),
      requirement({ edgeId: "a", destinationNodeId: "A" }),
      requirement({ edgeId: "b", destinationNodeId: "B" }),
    ];
    const records = [
      record({ edgeId: "b", destinationNodeId: "B", status: "lost" }),
      record({ edgeId: "unknown", status: "damaged" }),
      record({ edgeId: "c", destinationNodeId: "C", receiverAck: undefined }),
      record({ edgeId: "a", destinationNodeId: "A" }),
    ];
    const expected = evaluateHandoffs(requirements, records, validVerifier);
    expect(evaluateHandoffs([...requirements].reverse(), [...records].reverse(), validVerifier)).toEqual(expected);
    expect(evaluateHandoffs([requirements[1], requirements[2], requirements[0]],
      [records[2], records[0], records[3], records[1]], validVerifier)).toEqual(expected);
  });

  it("sorts edges and node lists by UTF-16 code units", () => {
    const names = ["ä", "\uE000", "a", "😀", "Z"];
    const sorted = ["Z", "a", "ä", "😀", "\uE000"];
    const requirements = names.map((name) => requirement({ edgeId: name, destinationNodeId: name }));
    const records = names.map((name) => record({ edgeId: name, destinationNodeId: name }));
    const advanced = evaluateHandoffs(requirements, records, validVerifier);
    expect(advanced.edges.map((edge) => edge.edgeId)).toEqual(sorted);
    expect(advanced.readyNodes).toEqual(sorted);
    expect(evaluateHandoffs(requirements, records.map((item) => ({ ...item, discrepancy: true })), validVerifier).blockedNodes)
      .toEqual(sorted);
  });

  it("uses destination ID as the secondary edge sort key", () => {
    const result = evaluateHandoffs([
      requirement({ destinationNodeId: "z" }), requirement({ destinationNodeId: "A" }),
    ], [], validVerifier);
    expect(result.edges.map((edge) => [edge.edgeId, edge.destinationNodeId])).toEqual([["edge", "A"], ["edge", "z"]]);
  });

  it("never mutates input arrays or their nested data", () => {
    const requirements = [requirement({ edgeId: "z" }), requirement({ edgeId: "a" })];
    const records = [record({ edgeId: "z" }), record({ edgeId: "a" })];
    const before = structuredClone({ requirements, records });
    deepFreeze(requirements);
    deepFreeze(records);
    expect(() => evaluateHandoffs(requirements, records, validVerifier)).not.toThrow();
    expect({ requirements, records }).toEqual(before);
  });

  it("advances an honest release, delivery, then receipt sequence", () => {
    const delivered = record();
    const value = { ...delivered, custody: [], observations: [], stateFacts: {},
      senderRelease: { signerId: "sender", at: 1000, signature: "" }, receiverAck: undefined };
    delete (value as Partial<HandoffRecord>).status;
    value.senderRelease.signature = signature("sender", releaseMessage(value as HandoffRecord));
    const signedRelease = structuredClone(value.senderRelease);

    const complete: HandoffRecord = { ...value, custody: delivered.custody, observations: delivered.observations,
      stateFacts: delivered.stateFacts, status: "delivered",
      receiverAck: { signerId: "receiver", at: 1100, signature: "" } };
    complete.receiverAck!.signature = signature("receiver", receiptMessage(complete));
    expect(complete.senderRelease).toEqual(signedRelease);
    expectIsolated(requirement(), complete, "advance", []);
  });

  it.each([
    ["jobId", (value: HandoffRecord) => { value.jobId = "other-job"; }],
    ["edgeId", (value: HandoffRecord) => { value.edgeId = "renamed-edge"; }],
    ["sourceNodeId", (value: HandoffRecord) => { value.sourceNodeId = "other-source"; }],
    ["destinationNodeId", (value: HandoffRecord) => { value.destinationNodeId = "other-destination-node"; }],
    ["semanticType", (value: HandoffRecord) => { value.semanticType = "part:replacement"; }],
    ["itemIds", (value: HandoffRecord) => { value.itemIds = ["other-item"]; }],
    ["quantity", (value: HandoffRecord) => { value.quantity = { value: 20.001, unit: "mm" }; }],
    ["container", (value: HandoffRecord) => { value.container = "other-container"; }],
    ["signerId", (value: HandoffRecord) => { value.senderRelease!.signerId = "impostor"; }],
    ["at", (value: HandoffRecord) => { value.senderRelease!.at = 1001; }],
  ] as const)("blocks changing signed release field %s", (_name, change) => {
    const value = record();
    change(value);
    expectIsolated(requirement({ edgeId: value.edgeId }), value, "blocked", ["signature-invalid"]);
  });

  it.each([
    ["custody", (value: HandoffRecord) => { value.custody[0].at = 1001; }],
    ["observations", (value: HandoffRecord) => { value.observations.push("extra-evidence"); }],
    ["status", (value: HandoffRecord) => { value.status = "damaged"; }],
    ["stateFacts", (value: HandoffRecord) => { value.stateFacts = { "fact:condition": { value: "dirty" } }; }],
    ["sender signature", (value: HandoffRecord) => { value.senderRelease!.signature += ":changed"; }],
  ] as const)("blocks changing signed receipt field %s", (_name, change) => {
    const value = record();
    change(value);
    expectIsolated(requirement(), value, "blocked", ["signature-invalid"]);
  });

  it("rejects a signed job-a record relabeled for job-b", () => {
    const value = record({ jobId: "job-a" });
    value.jobId = "job-b";
    expectIsolated(requirement({ jobId: "job-b" }), value, "blocked", ["signature-invalid"]);
  });

  it("blocks a record signed for a different required job", () => {
    expectIsolated(requirement({ jobId: "job-b" }), record({ jobId: "job-a" }), "blocked", ["job-mismatch"]);
  });

  it("reports both tampering and a job mismatch against the original job requirement", () => {
    const value = record({ jobId: "job-a" });
    value.jobId = "job-b";
    expectIsolated(requirement({ jobId: "job-a" }), value, "blocked", ["signature-invalid", "job-mismatch"]);
  });

  it("blocks a receipt without a release", () => {
    expectIsolated(requirement(), record({ senderRelease: undefined }), "blocked",
      ["signature-invalid", "sender-release-missing"]);
  });

  it("rejects signatures exchanged between release and receipt roles", () => {
    const value = record();
    [value.senderRelease!.signature, value.receiverAck!.signature] =
      [value.receiverAck!.signature, value.senderRelease!.signature];
    expectIsolated(requirement(), value, "blocked", ["signature-invalid"]);
  });

  it.each([
    ["window missing bounds", { window: {} }],
    ["reversed window", { window: { notBefore: 1100, notAfter: 1000 } }],
    ["fractional window time", { window: { notBefore: 1000.5, notAfter: 1100 } }],
    ["unsafe window time", { window: { notBefore: 1000, notAfter: Number.MAX_SAFE_INTEGER + 1 } }],
    ["non-string job", { jobId: 123 }],
    ["non-string source", { sourceNodeId: false }],
    ["non-string destination", { destinationNodeId: 123 }],
    ["non-string semantic type", { semanticType: 123 }],
    ["non-string expected item", { expectedItemIds: [123] }],
    ["substitutes not an array", { allowedSubstitutes: "part:replacement" }],
    ["malformed quantity", { quantity: { minimum: { value: "20", unit: "mm" }, maximum: { value: 21, unit: "mm" } } }],
    ["non-boolean repeat flag", { repeatAllowed: "yes" }],
    ["containers not an array", { acceptedContainers: "sealed-box" }],
    ["non-string sender", { senderId: 123 }],
    ["non-string receiver", { receiverId: false }],
    ["non-string custodian", { allowedCustodians: [false] }],
    ["malformed prerequisite", { receivingPrerequisites: [{}] }],
    ["non-string evidence", { requiredEvidence: [123] }],
  ] as const)("blocks malformed requirement: %s", (_name, patch) => {
    expectIsolated(requirement(patch as unknown as Partial<HandoffRequirement>), record(),
      "blocked", ["invalid-requirement"]);
  });

  it.each([
    ["custody missing", { custody: undefined }],
    ["custody a string", { custody: "courier" }],
    ["fractional transfer time", { custody: [{ from: "sender", to: "receiver", at: 1.5 }] }],
    ["unsafe transfer time", { custody: [{ from: "sender", to: "receiver", at: Number.MAX_SAFE_INTEGER + 1 }] }],
    ["non-string transfer party", { custody: [{ from: 123, to: "receiver", at: 1000 }] }],
    ["unknown status", { status: "unknown" }],
    ["status missing", { status: undefined }],
    ["itemIds missing", { itemIds: undefined }],
    ["non-string item", { itemIds: [123] }],
    ["string discrepancy", { discrepancy: "no" }],
    ["non-string job", { jobId: 123 }],
    ["non-string source", { sourceNodeId: false }],
    ["non-string destination", { destinationNodeId: 123 }],
    ["non-string semantic type", { semanticType: 123 }],
    ["non-string container", { container: false }],
    ["malformed quantity", { quantity: { value: "20", unit: "mm" } }],
    ["state facts missing", { stateFacts: undefined }],
    ["state facts an array", { stateFacts: [] }],
    ["malformed state fact", { stateFacts: { "fact:condition": { value: null } } }],
    ["observations missing", { observations: undefined }],
    ["non-string observation", { observations: [123] }],
    ["fractional release time", { senderRelease: { signerId: "sender", at: 1000.5, signature: "signed" } }],
    ["non-string receipt signer", { receiverAck: { signerId: false, at: 1100, signature: "signed" } }],
    ["non-string release signature", { senderRelease: { signerId: "sender", at: 1000, signature: 123 } }],
  ] as const)("blocks malformed record: %s", (_name, patch) => {
    const value = Object.assign(record(), patch) as unknown as HandoffRecord;
    expectIsolated(requirement(), value, "blocked", ["invalid-record"]);
  });

  it("blocks a malformed array record with a known edge ID", () => {
    const value = Object.assign([], { edgeId: "edge" }) as unknown as HandoffRecord;
    expectIsolated(requirement(), value, "blocked", ["invalid-record"]);
  });

  it.each([
    ["decreasing transfer times", { custody: [
      { from: "sender", to: "courier", at: 1050 }, { from: "courier", to: "receiver", at: 1049 },
    ] }, "custody-out-of-order"],
    ["transfer before window", { custody: [
      { from: "sender", to: "courier", at: 999 }, { from: "courier", to: "receiver", at: 1100 },
    ] }, "custody-outside-window"],
    ["transfer after window", { custody: [
      { from: "sender", to: "courier", at: 1000 }, { from: "courier", to: "receiver", at: 1101 },
    ] }, "custody-outside-window"],
    ["transfer before release", { senderRelease: { signerId: "sender", at: 1001, signature: "" } },
      "custody-before-release"],
    ["transfer after receipt", { receiverAck: { signerId: "receiver", at: 1099, signature: "" } },
      "custody-after-ack"],
  ] satisfies [string, Partial<HandoffRecord>, HandoffReason][])("blocks custody with %s", (_name, patch, reason) => {
    expectIsolated(requirement(), record(patch), "blocked", [reason]);
  });

  it("permits equal transfer times inside the inclusive window", () => {
    expectIsolated(requirement(), record({ custody: [
      { from: "sender", to: "courier", at: 1000 }, { from: "courier", to: "receiver", at: 1000 },
    ] }), "advance", []);
  });

  it.each(["requirement", "record"] as const)("isolates an exception reading one %s", (kind) => {
    const targetRequirement = requirement();
    const targetRecord = record();
    Object.defineProperty(kind === "requirement" ? targetRequirement : targetRecord,
      kind === "requirement" ? "window" : "stateFacts", {
        enumerable: true, get() { throw new Error("malformed edge input"); },
      });
    expectIsolated(targetRequirement, targetRecord, "blocked",
      [kind === "requirement" ? "invalid-requirement" : "invalid-record"]);
  });

  it.each(["requirement", "record"] as const)("isolates a throwing %s proxy", (kind) => {
    const handler = { ownKeys(): never { throw new Error("unreadable input"); } };
    expectIsolated(kind === "requirement" ? new Proxy(requirement(), handler) : requirement(),
      kind === "record" ? new Proxy(record(), handler) : record(), "blocked",
      [kind === "requirement" ? "invalid-requirement" : "invalid-record"]);
  });

  it("isolates verifier exceptions to their edge", () => {
    const verifier = (signerId: string, message: string, value: string): boolean => {
      if (message.includes('"edgeId":"edge"')) throw new Error("edge verifier failed");
      return validVerifier(signerId, message, value);
    };
    expectIsolated(requirement(), record(), "blocked", ["signature-invalid"], verifier);
  });

  it.each([
    ["null", null], ["undefined", undefined], ["boolean", false], ["number", 12], ["string", "record"],
    ["array", []], ["missing edge ID", {}], ["non-string edge ID", { edgeId: 123 }],
  ])("ignores unrouteable %s records", (_name, candidate) => {
    const requirements = [requirement(), requirement({ edgeId: "other-edge", destinationNodeId: "other-destination" })];
    const records = [record(), record({ edgeId: "other-edge", destinationNodeId: "other-destination" })];
    const baseline = evaluateHandoffs(requirements, records, validVerifier);
    const result = evaluateHandoffs(requirements, [...records, candidate] as HandoffRecord[], validVerifier);
    expect(result).toEqual(baseline);
    expect(result.edges).toEqual([
      { edgeId: "edge", destinationNodeId: "destination", decision: "advance", reasons: [] },
      { edgeId: "other-edge", destinationNodeId: "other-destination", decision: "advance", reasons: [] },
    ]);
  });

  it("exports exactly the frozen stable reason vocabulary", () => {
    const expected: HandoffReason[] = [
      "ack-before-release", "bound-uncertainty-unsupported", "conflicting-records", "container-not-accepted",
      "custodian-not-allowed", "custody-after-ack", "custody-before-release", "custody-empty",
      "custody-end-mismatch", "custody-gap", "custody-out-of-order", "custody-outside-window", "custody-start-mismatch",
      "damaged", "discrepancy", "endpoint-mismatch", "evidence-missing", "fact-missing", "invalid-fact",
      "invalid-predicate", "invalid-range", "invalid-record", "invalid-requirement", "item-ids-mismatch",
      "job-mismatch", "lost", "outside-bounds",
      "predicate-kind-unsupported", "receiver-ack-missing", "receiver-ack-outside-window", "record-missing",
      "sender-release-missing", "sender-release-outside-window", "signature-invalid", "substitute-accepted",
      "transit-too-long", "uncertainty-overlaps-bound", "uncertainty-overlaps-bound-no-repeat", "unit-incompatible",
      "value-mismatch", "value-type-mismatch", "wrong-part",
    ];
    expect(HANDOFF_REASON_CODES).toEqual(expected);
    expect(HANDOFF_REASON_CODES).toHaveLength(42);
    expect(Object.isFrozen(HANDOFF_REASON_CODES)).toBe(true);
    expect([...HANDOFF_REASON_CODES]).toEqual([...new Set(HANDOFF_REASON_CODES)].sort());
  });
});
