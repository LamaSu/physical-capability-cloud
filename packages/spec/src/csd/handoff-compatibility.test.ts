import { describe, expect, it, vi } from "vitest";
import type { Predicate } from "./composition.js";
import {
  evaluateHandoffs,
  HANDOFF_REASON_CODES,
  type HandoffReason,
  type HandoffRecord,
  type HandoffRequirement,
} from "./handoff-compatibility.js";

const validVerifier = () => true;
const condition: Predicate = {
  kind: "equals",
  left: { kind: "ref", ref: { kind: "fact", id: "condition" } },
  right: { kind: "literal", value: "clean" },
};

function requirement(patch: Partial<HandoffRequirement> = {}): HandoffRequirement {
  return {
    edgeId: "edge", sourceNodeId: "source", destinationNodeId: "destination",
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
  return {
    edgeId: "edge", sourceNodeId: "source", destinationNodeId: "destination",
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

  it.each([
    ["release only", { receiverAck: undefined }, "receiver-ack-missing"],
    ["ack only", { senderRelease: undefined }, "sender-release-missing"],
  ] satisfies [string, Partial<HandoffRecord>, HandoffReason][])("keeps %s pending", (_name, patch, reason) => {
    const verifier = vi.fn(validVerifier);
    expectReason(evaluate({}, patch, verifier), "pending", reason);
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
    const original = record()[field]!;
    expectReason(evaluate({}, { [field]: { ...original, signerId: "impostor" } }, verifier),
      "blocked", "signature-invalid");
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(verifier).toHaveBeenCalledWith("impostor", expect.any(String), original.signature);
  });

  it("verifies both signatures over the exact canonical record with only signature fields omitted", () => {
    const verifier = vi.fn(validVerifier);
    evaluate({}, {}, verifier);
    const message = 'pcc.handoff.v1\n{"container":"sealed-box","custody":[{"at":1000,"from":"sender","to":"courier"},{"at":1100,"from":"courier","to":"receiver"}],"destinationNodeId":"destination","discrepancy":false,"edgeId":"edge","itemIds":["serial-a","serial-b"],"observations":["inspection","photo"],"quantity":{"uncertainty":0.01,"unit":"mm","value":20},"receiverAck":{"at":1100,"signerId":"receiver"},"semanticType":"part:widget","senderRelease":{"at":1000,"signerId":"sender"},"sourceNodeId":"source","stateFacts":{"fact:condition":{"value":"clean"}},"status":"delivered"}';
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(verifier).toHaveBeenCalledWith("sender", message, "sender-signature");
    expect(verifier).toHaveBeenCalledWith("receiver", message, "receiver-signature");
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

  it("exports exactly the frozen stable reason vocabulary", () => {
    const expected: HandoffReason[] = [
      "ack-before-release", "bound-uncertainty-unsupported", "conflicting-records", "container-not-accepted",
      "custodian-not-allowed", "custody-empty", "custody-end-mismatch", "custody-gap", "custody-start-mismatch",
      "damaged", "discrepancy", "endpoint-mismatch", "evidence-missing", "fact-missing", "invalid-fact",
      "invalid-predicate", "invalid-range", "item-ids-mismatch", "lost", "outside-bounds",
      "predicate-kind-unsupported", "receiver-ack-missing", "receiver-ack-outside-window", "record-missing",
      "sender-release-missing", "sender-release-outside-window", "signature-invalid", "substitute-accepted",
      "transit-too-long", "uncertainty-overlaps-bound", "uncertainty-overlaps-bound-no-repeat", "unit-incompatible",
      "value-mismatch", "value-type-mismatch", "wrong-part",
    ];
    expect(HANDOFF_REASON_CODES).toEqual(expected);
    expect(HANDOFF_REASON_CODES).toHaveLength(35);
    expect(Object.isFrozen(HANDOFF_REASON_CODES)).toBe(true);
    expect([...HANDOFF_REASON_CODES]).toEqual([...new Set(HANDOFF_REASON_CODES)].sort());
  });
});
