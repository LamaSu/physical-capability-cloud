import { sha256 } from "@noble/hashes/sha256";
import { describe, expect, it } from "vitest";
import {
  acceptedDealDigest,
  acceptedDealPreimage,
  compileAcceptedPlan,
  type AcceptedPlanInput,
  type AcceptedPlanNode,
  type CompiledAcceptedPlan,
  type ProgramGate,
} from "./accepted-plan-compiler.js";
import { canonicalize } from "../util/canonical.js";
import { RECOGNIZED_ACCEPTED_DEAL_DOMAINS, readSealedAcceptedDeal } from "./sealed-deal-read.js";

const ADDR = (b: string) => `0x${b.repeat(20)}` as `0x${string}`;
const DIG = (b: string) => `0x${b.repeat(32)}`;
const USDC = 1_000_000n;
const PROGRAM_T2 = DIG("d2");
const DOC = "e62809887a42910a8af353d240984a2c971d5bc5567f9e0b046b5c14557dd8f3";

const gate: ProgramGate = ({ csd, tierKey, committedProgramHash }) =>
  csd === "document-print-and-mail" && tierKey === "tier2" && committedProgramHash?.toLowerCase() === PROGRAM_T2
    ? { ok: true }
    : { ok: false, code: "program-hash-mismatch" };

function node(partial: Partial<AcceptedPlanNode> & { nodeId: string }): AcceptedPlanNode {
  return {
    capabilityId: `cap-${partial.nodeId}`,
    capabilityType: "document-printing",
    csd: "document-print-and-mail",
    tierKey: "tier0",
    operator: ADDR("AA"),
    payoutAddress: ADDR("A1"),
    grossBaseUnits: 10n * USDC,
    matchedCapabilityDigest: DIG("0C"),
    committedProgramHash: null,
    evidenceRequirements: [{ requirementId: "r", evidenceTypeId: "receipt.kernel_signed", tier: 0 }],
    ...partial,
  };
}

// Copied from execution-contract.test.ts so this fixture does not import another test suite.
function goldenPlan(over: { print?: Partial<AcceptedPlanNode>; mail?: Partial<AcceptedPlanNode> } = {}): AcceptedPlanInput {
  return {
    planId: "plan.resv-1",
    requestId: "req-42",
    payer: ADDR("11"),
    currency: "USDC",
    feeBps: 235,
    feeRecipient: ADDR("fe"),
    reclaimAt: 1_900_604_800n,
    nodes: [
      node({
        nodeId: "print",
        tierKey: "tier2",
        committedProgramHash: PROGRAM_T2.toUpperCase().replace("0X", "0x"),
        grossBaseUnits: 6_500_000n,
        evidenceRequirements: [{ requirementId: "print.kernel-log", evidenceTypeId: "execution_completed", tier: 2 }],
        inputs: { documentHash: DOC, pages: 2, copies: 1, duplex: false, notes: null },
        constraints: { deadline: "2026-09-30T00:00:00.000Z", maxRetries: 2 },
        ...over.print,
      }),
      node({
        nodeId: "mail",
        capabilityType: "mail.drop",
        csd: "courier-route",
        operator: ADDR("bb"),
        payoutAddress: ADDR("b1"),
        grossBaseUnits: 3_250_000n,
        matchedCapabilityDigest: DIG("0d"),
        evidenceRequirements: [{ requirementId: "drop.declared", evidenceTypeId: "decl.self_attested", tier: 0 }],
        inputs: { recipient: { name: "Clerk of Court", city: "Zürich — 東京 ✓", lines: ["60 Centre St"] } },
        ...over.mail,
      }),
    ],
    edges: [{ from: "print", to: "mail" }],
    reservation: { reservationId: "resv-1", requestId: "req-42", currency: "USDC", maxAmountBaseUnits: 20n * USDC },
  };
}

function compiled(p: AcceptedPlanInput = goldenPlan()): CompiledAcceptedPlan {
  const r = compileAcceptedPlan(p, { assertProgramForTier: gate });
  if (!r.ok) throw new Error(JSON.stringify(r.violations));
  return r.plan;
}

function digest(text: string): string {
  return `0x${Array.from(sha256(new TextEncoder().encode(text)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function leafPaths(value: unknown, path: string[] = []): string[][] {
  if (value === null || typeof value === "string" || typeof value === "number") return [path];
  if (typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, [...path, key]));
}

function changeLeaf(preimage: string, path: string[]): string {
  const copy: Record<string, unknown> = JSON.parse(preimage);
  let parent = copy;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
  const key = path[path.length - 1];
  const value = parent[key];
  parent[key] = value === null ? DIG("00") : typeof value === "number" ? value + 1 : `${value}0`;
  return canonicalize(copy);
}

function isDeepFrozen(value: unknown): boolean {
  return value === null || typeof value !== "object"
    || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));
}

const { acceptedDealDigest: sealed, ...rest } = compiled();
const pre = acceptedDealPreimage(rest);
const bonded = {
  ...rest,
  bonds: {
    fundingOrder: [rest.jobs[0].jobId],
    entries: [{
      nodeId: "print",
      jobId: rest.jobs[0].jobId,
      operator: rest.jobs[0].operator,
      kind: "lead" as const,
      amountBaseUnits: 1n,
      covered: [],
    }],
  },
};
const pre2 = acceptedDealPreimage(bonded);
const d2 = acceptedDealDigest(bonded);

describe("readSealedAcceptedDeal", () => {
  it("recognizes only the frozen v2 domain list", () => {
    expect(RECOGNIZED_ACCEPTED_DEAL_DOMAINS).toEqual(["PCC:accepted-deal:v2"]);
    expect(Object.isFrozen(RECOGNIZED_ACCEPTED_DEAL_DOMAINS)).toBe(true);
  });

  it("reads the golden deal and accepts upper-case digest hex", () => {
    const result = readSealedAcceptedDeal(pre, sealed);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.domain).toBe("PCC:accepted-deal:v2");
    expect(result.deal.planId).toBe("plan.resv-1");
    expect(result.deal).not.toHaveProperty("bonds");
    expect(readSealedAcceptedDeal(pre, `0x${sealed.slice(2).toUpperCase()}`)).toEqual(result);
  });

  it("reads optional bonds with decimal string amounts", () => {
    const result = readSealedAcceptedDeal(pre2, d2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const bonds = result.deal.bonds as { entries: Array<{ amountBaseUnits: string }> };
    expect(bonds.entries[0].amountBaseUnits).toBe("1");
    expect(result.deal).toEqual(JSON.parse(pre2));
  });

  it.each([
    { name: "golden", preimage: pre, approvedDigest: sealed },
    { name: "bonded", preimage: pre2, approvedDigest: d2 },
  ])("returns an owned, deeply frozen $name deal", ({ preimage, approvedDigest }) => {
    const first = readSealedAcceptedDeal(preimage, approvedDigest);
    const second = readSealedAcceptedDeal(preimage, approvedDigest);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(isDeepFrozen(first.deal)).toBe(true);
    expect(first.deal).toEqual(JSON.parse(preimage));
    expect(first.deal).not.toBe(second.deal);
    expect(first.deal.jobs).not.toBe(second.deal.jobs);
    const jobs = first.deal.jobs as Array<{ units: Array<{ payouts: Array<{ amount: string }> }> }>;
    expect(() => { jobs[0].units[0].payouts[0].amount = "0"; }).toThrow(TypeError);
    expect(second.deal).toEqual(JSON.parse(preimage));
  });

  it.each([
    { name: "golden", preimage: pre, approvedDigest: sealed, extraPaths: [] },
    {
      name: "bonded", preimage: pre2, approvedDigest: d2,
      extraPaths: ["bonds.entries.0.amountBaseUnits", "bonds.entries.0.operator"],
    },
  ])("rejects every individual material leaf change in the $name deal", ({ preimage, approvedDigest, extraPaths }) => {
    const paths = leafPaths(JSON.parse(preimage));
    expect(paths.length).toBeGreaterThan(40);
    expect(paths.map((path) => path.join("."))).toEqual(expect.arrayContaining([
      "domain",
      "jobs.0.payer",
      "jobs.0.units.0.feeRecipient",
      "jobs.0.units.0.payouts.0.recipient",
      "jobs.0.units.0.payouts.0.amount",
      "nodeToUnit.0.committedProgramHash",
      "nodeToUnit.0.planHash",
      "nodeToUnit.0.canonicalPlanHash",
      "agreementHash",
      "compositionRoot",
      "reservationId",
      ...extraPaths,
    ]));
    for (const path of paths) {
      expect(readSealedAcceptedDeal(changeLeaf(preimage, path), approvedDigest), path.join("."))
        .toEqual({ ok: false, reason: "digest-mismatch" });
    }
  });

  it("rejects reversed jobs against the approved digest", () => {
    const changed = JSON.parse(pre);
    changed.jobs.reverse();
    expect(readSealedAcceptedDeal(canonicalize(changed), sealed)).toEqual({ ok: false, reason: "digest-mismatch" });
  });

  it.each(["PCC:accepted-deal:v1", "PCC:accepted-deal:v3", undefined, null, 2])(
    "refuses domain %s even with its own matching digest",
    (domain) => {
      const changed = JSON.parse(pre);
      if (domain === undefined) delete changed.domain;
      else changed.domain = domain;
      const text = canonicalize(changed);
      expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "unrecognized-version" });
    },
  );

  it("refuses an extra top-level key with a matching digest", () => {
    const text = canonicalize({ ...JSON.parse(pre), x: 1 });
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "malformed" });
  });

  it.each([
    "planId", "requestId", "reservationId", "currency", "currencyDecimals", "totalObligationBaseUnits",
    "compositionRoot", "capabilityContractRoot", "agreementHash", "economicTermsHash", "rightsTermsHash", "jobs", "nodeToUnit",
  ])("refuses a missing %s with a matching digest", (key) => {
    const changed = JSON.parse(pre);
    delete changed[key];
    const text = canonicalize(changed);
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "malformed" });
  });

  it.each([
    null, [], "bonds", {}, { entries: [] }, { fundingOrder: [] },
    { fundingOrder: {}, entries: [] }, { fundingOrder: [], entries: null },
  ])("refuses malformed bonds %j with a matching digest", (bonds) => {
    const text = canonicalize({ ...JSON.parse(pre), bonds });
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses non-canonical JSON with a matching digest", () => {
    const text = JSON.stringify(JSON.parse(pre), null, 1);
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "not-canonical" });
  });

  it.each(["9007199254740992", "1e400"])("catches non-canonical number %s", (number) => {
    const text = pre.replace('"currencyDecimals":6', `"currencyDecimals":${number}`);
    expect(text).not.toBe(pre);
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "not-canonical" });
  });

  it.each(["[]", "nope", "null", "42", '"deal"', "true"])("refuses malformed input %s with a matching digest", (text) => {
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "malformed" });
  });

  it.each(["0x12", "", `0X${sealed.slice(2)}`, `0x${"g".repeat(64)}`, `${sealed}\n`])(
    "refuses malformed digest %j",
    (approvedDigest) => {
      expect(readSealedAcceptedDeal(pre, approvedDigest)).toEqual({ ok: false, reason: "malformed-digest" });
    },
  );

  it("checks digest syntax, digest equality, canonicality, and version before shape", () => {
    expect(readSealedAcceptedDeal("nope", "0x12")).toEqual({ ok: false, reason: "malformed-digest" });
    expect(readSealedAcceptedDeal("nope", sealed)).toEqual({ ok: false, reason: "digest-mismatch" });
    const unknown = { domain: "PCC:accepted-deal:v3", x: 1 };
    const spaced = JSON.stringify(unknown, null, 1);
    expect(readSealedAcceptedDeal(spaced, digest(spaced))).toEqual({ ok: false, reason: "not-canonical" });
    const text = canonicalize(unknown);
    expect(readSealedAcceptedDeal(text, digest(text))).toEqual({ ok: false, reason: "unrecognized-version" });
  });

  it("never throws for runtime inputs outside the TypeScript signature", () => {
    const read = readSealedAcceptedDeal as (preimage: unknown, approvedDigest: unknown) => ReturnType<typeof readSealedAcceptedDeal>;
    const hostile = new Proxy({}, { get: () => { throw new Error("must not coerce"); } });
    for (const value of [null, undefined, 12, 1n, Symbol("input"), {}, hostile]) {
      expect(read(pre, value)).toEqual({ ok: false, reason: "malformed-digest" });
      expect(read(value, sealed).ok).toBe(false);
    }
  });
});
