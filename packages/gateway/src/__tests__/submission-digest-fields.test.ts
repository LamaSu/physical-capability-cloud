import { createHash } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  snapshotSubmission,
  submissionDigest,
  type ExternalPlanSubmission,
} from "../services/external-plan-seam.js";
import { revalidatePlanSnapshots, type SnapshotClaim } from "../services/plan-snapshot-revalidation.js";

function makeSubmission(): ExternalPlanSubmission {
  return {
    requestId: "req-42",
    reservationId: "resv-1",
    nodes: [
      {
        nodeId: "print",
        capabilityId: "cap-print",
        price: "6.50",
        currency: "USDC",
        tierKey: "tier2",
        kernelId: "kernel-print",
        operator: `0x${"1".repeat(40)}`,
        capabilityType: "document-printing",
        csd: "csd-print",
        matchedCapabilityDigest: `0x${"a".repeat(64)}`,
        committedProgramHash: `0x${"b".repeat(64)}`,
        inputs: { documentHash: "c".repeat(64), pages: 2 },
        constraints: { deadline: "2026-09-30T00:00:00.000Z" },
      },
      {
        nodeId: "mail",
        capabilityId: "cap-mail",
        price: "2.00",
        currency: "USDC",
        tierKey: "tier1",
        kernelId: "kernel-mail",
        operator: `0x${"2".repeat(40)}`,
        capabilityType: "courier",
        csd: "csd-mail",
        matchedCapabilityDigest: `0x${"d".repeat(64)}`,
        committedProgramHash: null,
      },
    ],
    edges: [{ from: "print", to: "mail" }],
  };
}

function fingerprint(submission: ExternalPlanSubmission): string {
  const snapshot = snapshotSubmission(submission);
  if (snapshot === null) throw new Error("Synthetic submission must produce a snapshot");
  return submissionDigest(snapshot);
}

// Golden fingerprint for encoding "PCC:external-plan-submission:v2".
// Changing it breaks every outcome fingerprinted before.
const GOLDEN_FINGERPRINT = "0x4a3bcbeb6094a335b4323d5f289f3957bfc1fa9e059da77f007e552a46f42bae";

const changes: Array<[name: string, mutate: (submission: ExternalPlanSubmission) => void]> = [
  ["requestId", (s) => { s.requestId = "req-43"; }],
  ["reservationId", (s) => { s.reservationId = "resv-2"; }],
  ["print.nodeId", (s) => { s.nodes[0].nodeId = "print-other"; }],
  ["print.capabilityId", (s) => { s.nodes[0].capabilityId = "cap-print-other"; }],
  ["print.price", (s) => { s.nodes[0].price = "7.50"; }],
  ["print.currency", (s) => { s.nodes[0].currency = "USDT"; }],
  ["print.tierKey", (s) => { s.nodes[0].tierKey = "tier3"; }],
  ["print.kernelId", (s) => { s.nodes[0].kernelId = "kernel-print-other"; }],
  ["print.operator", (s) => { s.nodes[0].operator = `0x${"3".repeat(40)}`; }],
  ["print.capabilityType", (s) => { s.nodes[0].capabilityType = "photo-printing"; }],
  ["print.csd", (s) => { s.nodes[0].csd = "csd-print-other"; }],
  ["print.matchedCapabilityDigest", (s) => { s.nodes[0].matchedCapabilityDigest = `0x${"e".repeat(64)}`; }],
  ["print.committedProgramHash", (s) => { s.nodes[0].committedProgramHash = `0x${"f".repeat(64)}`; }],
  ["mail.nodeId", (s) => { s.nodes[1].nodeId = "mail-other"; }],
  ["mail.price", (s) => { s.nodes[1].price = "3.00"; }],
  ["mail.operator", (s) => { s.nodes[1].operator = `0x${"4".repeat(40)}`; }],
  ["mail.matchedCapabilityDigest", (s) => { s.nodes[1].matchedCapabilityDigest = `0x${"e".repeat(64)}`; }],
  ["mail.committedProgramHash", (s) => { s.nodes[1].committedProgramHash = `0x${"f".repeat(64)}`; }],
  ["print.inputs.pages", (s) => { s.nodes[0].inputs!.pages = 3; }],
  ["print.constraints.deadline", (s) => { s.nodes[0].constraints!.deadline = "2026-10-01T00:00:00.000Z"; }],
  ["print.inputs removed", (s) => { delete s.nodes[0].inputs; }],
  ["mail.inputs added as {}", (s) => { s.nodes[1].inputs = {}; }],
  ["edge.from", (s) => { s.edges[0].from = "mail"; }],
  ["edge.to", (s) => { s.edges[0].to = "print"; }],
  ["edge removed", (s) => { s.edges.splice(0, 1); }],
  ["extra edge added", (s) => { s.edges.push({ from: "mail", to: "print" }); }],
  ["edges list emptied", (s) => { s.edges = []; }],
  ["mail.committedProgramHash null vs absent", (s) => { delete s.nodes[1].committedProgramHash; }],
  ["print.price 6.50 vs 6.5", (s) => { s.nodes[0].price = "6.5"; }],
  ["nodes list reversed", (s) => { s.nodes.reverse(); }],
  ["third node appended", (s) => { s.nodes.push({ ...s.nodes[1], nodeId: "archive" }); }],
];

describe("external plan submission fingerprint", () => {
  let testCount = 0;
  let assertionCount = 0;

  afterEach(() => {
    testCount += 1;
    assertionCount += expect.getState().assertionCalls;
  });

  afterAll(() => {
    console.info(`submission-digest-fields: ${testCount} tests, ${assertionCount} assertions`);
  });

  it("pins the golden fingerprint for PCC:external-plan-submission:v2", () => {
    expect.assertions(2);
    const digest = fingerprint(makeSubmission());
    expect(digest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(digest).toBe(GOLDEN_FINGERPRINT);
  });

  it.each([null, ""])("treats kitDigest %j as absent: the snapshot and v2 fingerprint match a node without one", (kitDigest) => {
    const submission = makeSubmission();
    Object.assign(submission.nodes[0]!, { kitDigest });
    const snapshot = snapshotSubmission(submission);
    expect(snapshot).not.toBeNull();
    expect(Object.keys(snapshot!.nodes[0]!)).not.toContain("kitDigest");
    expect(snapshot).toStrictEqual(snapshotSubmission(makeSubmission()));
    expect(fingerprint(submission)).toBe(GOLDEN_FINGERPRINT);
  });

  it.each([false, 0, {}])("refuses kitDigest %j on its step with kit-digest-malformed, keeping the v2 fingerprint bytes", (kitDigest) => {
    const submission = makeSubmission();
    Object.assign(submission.nodes[0]!, { kitDigest });
    const snapshot = snapshotSubmission(submission);
    expect(snapshot).not.toBeNull();
    // The value is kept for revalidation, never dropped as if the step named no kit.
    expect(Object.keys(snapshot!.nodes[0]!)).toContain("kitDigest");
    expect(fingerprint(submission)).toBe(GOLDEN_FINGERPRINT);
    const verdicts = revalidatePlanSnapshots(snapshot!.nodes as unknown as SnapshotClaim[], {
      loadCapabilities: () => [], loadKernels: () => [], csdForType: () => null,
    }).verdicts;
    expect(verdicts).toContainEqual({ nodeId: "print", status: "invalid-claim", reason: "kit-digest-malformed" });
    expect(verdicts.find((v) => v.nodeId === "mail")?.status).not.toBe("invalid-claim");
  });

  it("pins the kit-bearing fingerprint for PCC:external-plan-submission:kit-claims:v1", () => {
    expect.assertions(2);
    const submission = makeSubmission();
    const kitDigest = `0x${"e".repeat(64)}`;
    submission.nodes[0].kitDigest = kitDigest;
    const expectedPreimage = JSON.stringify([
      "PCC:external-plan-submission:kit-claims:v1",
      ["s", "req-42"],
      ["s", "resv-1"],
      [
        [
          ["s", "print"], ["s", "cap-print"], ["s", "6.50"], ["s", "USDC"], ["s", "tier2"],
          ["s", "kernel-print"], ["s", `0x${"1".repeat(40)}`], ["s", "document-printing"],
          ["s", "csd-print"], ["s", `0x${"a".repeat(64)}`], ["s", `0x${"b".repeat(64)}`],
          ["ej", JSON.stringify({ documentHash: "c".repeat(64), pages: 2 })],
          ["ej", JSON.stringify({ deadline: "2026-09-30T00:00:00.000Z" })],
          ["k", ["s", kitDigest]],
        ],
        [
          ["s", "mail"], ["s", "cap-mail"], ["s", "2.00"], ["s", "USDC"], ["s", "tier1"],
          ["s", "kernel-mail"], ["s", `0x${"2".repeat(40)}`], ["s", "courier"], ["s", "csd-mail"],
          ["s", `0x${"d".repeat(64)}`], ["z"], ["ea"], ["ea"],
        ],
      ],
      [[["s", "print"], ["s", "mail"]]],
    ]);
    const expectedDigest = `0x${createHash("sha256").update(expectedPreimage, "utf8").digest("hex")}`;
    expect(expectedDigest).toBe("0xc7921936506ffb0bff869bf606476de84aa36bbb43116976f5d551ffcb8d56b2");
    expect(fingerprint(submission)).toBe(expectedDigest);
  });

  it("changes submissionDigest when submitted nodes are reordered", () => {
    expect.assertions(1);
    const submission = makeSubmission();
    const before = fingerprint(submission);
    submission.nodes.reverse();
    expect(fingerprint(submission)).not.toBe(before);
  });

  it("declares at least 30 uniquely named single-field changes", () => {
    expect.assertions(2);
    expect(changes.length).toBeGreaterThanOrEqual(30);
    expect(new Set(changes.map(([name]) => name)).size).toBe(changes.length);
  });

  it.each(changes)("changes the fingerprint for %s", (_name, mutate) => {
    expect.assertions(1);
    const submission = makeSubmission();
    mutate(submission);
    expect(fingerprint(submission)).not.toBe(GOLDEN_FINGERPRINT);
  });

  it("fingerprints two fresh fixtures identically", () => {
    expect.assertions(2);
    const first = fingerprint(makeSubmission());
    const second = fingerprint(makeSubmission());
    expect(first).toBe(GOLDEN_FINGERPRINT);
    expect(second).toBe(first);
  });

  it("fingerprints two snapshots of the same object identically", () => {
    expect.assertions(2);
    const submission = makeSubmission();
    const first = snapshotSubmission(submission);
    const second = snapshotSubmission(submission);
    if (first === null || second === null) throw new Error("Synthetic submission must produce snapshots");
    const firstDigest = submissionDigest(first);
    expect(firstDigest).toBe(GOLDEN_FINGERPRINT);
    expect(submissionDigest(second)).toBe(firstDigest);
  });

  it("returns null when nodes is not an array", () => {
    expect.assertions(1);
    expect(snapshotSubmission({ ...makeSubmission(), nodes: {} })).toBeNull();
  });
});
