/**
 * PX-12: the approval preview is computed on the server, from server-owned facts. These tests pin
 * where each fact comes from: the protocol fee from configuration (and says so when it is missing),
 * rate schedules from the contributors registry (a pin verifies only against a sealed body), and the
 * forbidden recipients from configuration. The agreement itself is only ever the author's proposal.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { canonicalize, computeScheduleHash, economics, type RateSchedule } from "@pcc/spec";
import { configuredProtocolFee, economicsRoutes } from "../routes/economics.js";
import { closeStore, getRepos, initStore } from "../db.js";

const TREASURY = "0xfee0000000000000000000000000000000000fee";
/** The moment every example agreement was priced; the tests' clock starts a minute later. */
const AS_OF = economics.exampleSparePrinter().asOf;
const at = (unixSeconds: number) => vi.setSystemTime(unixSeconds * 1000);
const ENV_KEYS = ["PCC_PROTOCOL_FEE_BPS", "PCC_PROTOCOL_FEE_RECIPIENT", "PCC_FORBIDDEN_RECIPIENTS"] as const;

async function buildApp(): Promise<FastifyInstance> {
  process.env.PCC_DB_PATH = ":memory:";
  initStore({ seed: false });
  const app = Fastify({ logger: false });
  await app.register(economicsRoutes);
  await app.ready();
  return app;
}

type Preview = economics.EconomicPreviewDTO;

describe("PX-12 economics routes", () => {
  let app: FastifyInstance;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    // Only Date is faked: the seam's timing rules read the server's clock, and nothing else should move.
    vi.useFakeTimers({ toFake: ["Date"] });
    at(AS_OF + 60);
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.PCC_PROTOCOL_FEE_BPS = "235";
    process.env.PCC_PROTOCOL_FEE_RECIPIENT = TREASURY;
    delete process.env.PCC_FORBIDDEN_RECIPIENTS;
    app = await buildApp();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    closeStore();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const preview = async (payload: object) => {
    const res = await app.inject({ method: "POST", url: "/api/economics/preview", payload });
    return { status: res.statusCode, preview: res.json<{ preview: Preview }>().preview };
  };

  it("lists the templates an agent or a person can start from", async () => {
    const res = await app.inject({ method: "GET", url: "/api/economics/templates" });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ templates: Array<{ templateId: string }> }>().templates.map((t) => t.templateId)).toEqual([
      "spare-printer",
      "print-and-mail",
      "guild-repair",
      "lab-assay",
      "deck-milestones",
    ]);
  });

  it("exposes template version, hash and scalar slot declarations without their paths", async () => {
    const res = await app.inject({ method: "GET", url: "/api/economics/templates" });
    expect(res.statusCode).toBe(200);
    const listed = res.json<{ templates: Array<{
      templateId: string; version: number; templateHash: string;
      slots: Array<{ name: string; kind: string; default: string | number }>;
    }> }>().templates;
    expect(listed.map((x) => x.templateId)).toEqual(economics.AGREEMENT_TEMPLATES_V1.map((x) => x.template.templateId));
    for (const [i, entry] of listed.entries()) {
      const catalog = economics.AGREEMENT_TEMPLATES_V1[i]!;
      expect(entry.version).toBe(1);
      expect(entry.templateHash).toBe(catalog.templateHash);
      expect(entry.slots).toHaveLength(catalog.template.slots.length);
      for (const [j, item] of entry.slots.entries()) {
        expect(Object.keys(item).sort()).toEqual(["default", "kind", "name"]);
        const declared = catalog.template.slots[j]!;
        expect(item).toEqual({ name: declared.name, kind: declared.kind, default: declared.default });
      }
    }
  });

  it("previews a template with the server's fee checked, and default what-if scenarios", async () => {
    const { status, preview: p } = await preview({ templateId: "deck-milestones" });
    expect(status).toBe(200);
    expect(p.status).toBe("compiles");
    expect(p.protocolFee!.verified).toBe(true);
    expect(p.totals!.maxSpend.display).toBe("8000.00 USDC");
    expect(p.scenarios.map((s) => s.scenarioId)).toEqual(["all-released", "step-1-fails", "step-2-fails", "step-3-fails", "price-20-lower"]);
    const buildFails = p.scenarios.find((s) => s.scenarioId === "step-2-fails")!;
    if (!buildFails.compiles) throw new Error("fixture");
    expect(buildFails.payer.refunded.display).toBe("6500.00 USDC");
    // 20% lower still covers the deck's fixed costs: the homeowner would spend 6,400.
    const cheaper = p.scenarios.find((s) => s.scenarioId === "price-20-lower")!;
    if (!cheaper.compiles) throw new Error("fixture");
    expect(cheaper.payer.spent.display).toBe("6400.00 USDC");
  });

  it("the default what-ifs state every unit's outcome, and their amounts are what they were before outcomes were required", async () => {
    const { preview: p } = await preview({ templateId: "deck-milestones" });
    const amounts = p.scenarios.map((s) => {
      if (!s.compiles) throw new Error(`${s.scenarioId}: ${s.reasons.join("; ")}`);
      return [s.scenarioId, s.payer.spent.amount, s.payer.refunded.amount, s.payer.reserved.amount, s.fee.amount, s.paid.map((x) => [x.partyId, x.amount.amount])];
    });
    expect(amounts).toEqual([
      ["all-released", "8000000000", "0", "0", "188000000", [["contractor", "3673600000"], ["designer", "600000000"], ["inspector", "250000000"], ["insurer", "78000000"], ["lumber", "3210400000"]]],
      ["step-1-fails", "7200000000", "800000000", "0", "169200000", [["contractor", "3492400000"], ["inspector", "250000000"], ["insurer", "78000000"], ["lumber", "3210400000"]]],
      ["step-2-fails", "1500000000", "6500000000", "0", "35250000", [["contractor", "614750000"], ["designer", "600000000"], ["inspector", "250000000"]]],
      ["step-3-fails", "7300000000", "700000000", "0", "171550000", [["contractor", "3240050000"], ["designer", "600000000"], ["insurer", "78000000"], ["lumber", "3210400000"]]],
      ["price-20-lower", "6400000000", "0", "0", "150400000", [["contractor", "2126800000"], ["designer", "600000000"], ["inspector", "250000000"], ["insurer", "62400000"], ["lumber", "3210400000"]]],
    ]);
    for (const templateId of economics.AGREEMENT_TEMPLATES.map((t) => t.templateId)) {
      const { preview: t } = await preview({ templateId });
      for (const s of t.scenarios) {
        if (!s.compiles) expect(s.reasons.join("; "), `${templateId}/${s.scenarioId}`).not.toContain("does not say what happens to every step");
      }
    }
  });

  it("a posted scenario that leaves one unit's outcome unstated does not compile, and names that unit", async () => {
    const { status, preview: p } = await preview({
      templateId: "deck-milestones",
      scenarios: [
        {
          scenarioId: "inspection-unstated",
          label: "The inspection is left out",
          grossOverrides: [],
          usesOverrides: [],
          outcomes: [
            { unitRef: "m1-design", outcome: "released" },
            { unitRef: "m2-build", outcome: "refunded" },
          ],
        },
      ],
    });
    expect(status).toBe(200);
    expect(p.status).toBe("compiles");
    expect(p.scenarios).toHaveLength(1);
    const [s] = p.scenarios;
    expect(s!.scenarioId).toBe("inspection-unstated");
    expect(s!.compiles).toBe(false);
    if (s!.compiles) throw new Error("expected a refusal");
    expect(s!.reasons).toHaveLength(1);
    expect(s!.reasons[0]).toContain("does not say what happens to every step");
    expect(s!.reasons[0]).toContain('"m3-inspect"');
  });

  it("a price that no longer covers a fixed upstream cost is shown as not compiling, with the reason", async () => {
    const { preview: p } = await preview({ templateId: "print-and-mail" });
    const cheaper = p.scenarios.find((s) => s.scenarioId === "price-20-lower")!;
    if (cheaper.compiles) throw new Error("expected the print step to be under water");
    expect(cheaper.reasons[0]).toContain("The payments add up to more than the price");
  });

  it("a template takes the fee PCC actually charges", async () => {
    process.env.PCC_PROTOCOL_FEE_BPS = "100";
    const { preview: p } = await preview({ templateId: "print-and-mail" });
    expect(p.protocolFee!.percent).toBe("1.00%");
    expect(p.totals!.protocolFee.display).toBe("0.22 USDC");
  });

  it("an author's agreement is held to the server's fee, not the other way round", async () => {
    const ag = economics.exampleLabAssay();
    ag.fee = { feeBps: 1000, feeRecipient: ag.parties.find((x) => x.partyId === "lab")!.payTo };
    const { preview: p } = await preview({ agreement: ag });
    expect(p.status).toBe("refused");
    expect(p.refusals.map((r) => [r.code, r.path])).toEqual([["FEE_INVALID", ["fee", "server-fee"]]]);
  });

  it("without a configured fee, the preview says the fee is unchecked instead of vouching for it", async () => {
    delete process.env.PCC_PROTOCOL_FEE_BPS;
    const { preview: p } = await preview({ agreement: economics.examplePrintAndMail() });
    expect(p.status).toBe("compiles");
    expect(p.protocolFee!.verified).toBe(false);
    expect(p.headline).toContain("not yet checked");
  });

  it("a pinned royalty verifies only against the sealed schedule in the registry", async () => {
    const ag = economics.exampleSparePrinter();
    // Not in the registry: the license needs the rate checked, so the preview is a refusal.
    const before = await preview({ agreement: ag });
    expect(before.preview.refusals.map((r) => r.code)).toEqual(["RATE_UNVERIFIED"]);
    // Published to the registry: the same agreement now previews, with the rate marked verified.
    const s = economics.PRINTER_KIT_SCHEDULE;
    getRepos().contributors.publishSchedule({
      scheduleHash: s.scheduleHash,
      version: s.version,
      segmentsJson: canonicalize(s.segments),
      notes: s.notes ?? null,
      publishedBy: "0x00000000000000000000000000000000009a1a03",
      publishedAt: s.publishedAt,
    });
    const after = await preview({ agreement: ag });
    expect(after.preview.status).toBe("compiles");
    expect(after.preview.rates[0]).toMatchObject({ verified: true, scheduleSource: "registry" });
    expect(after.preview.rates[0]!.note).toBe("Checked against the rate schedule published in PCC's registry, at the time of this agreement.");
  });

  it("a registry body the compiler cannot use is left out, so the refusal names the clause, not the agreement", async () => {
    // Sealed before the registry checked number ranges: 2^53 hashed fine then, but it is not one number to every
    // reader, and the canonical form now has no form for it at all (evidence's D5, #359). So the row is built as the
    // literal bytes it was stored with and their sha256 (computeScheduleHash's algorithm), never through canonicalize.
    const segmentsJson = '[{"bpsHigh":40,"bpsLow":40,"endTime":null,"kind":"piecewise-value","startTime":0,"thresholdCents":9007199254740992}]';
    const scheduleHash = `0x${createHash("sha256").update(`{"segments":${segmentsJson},"version":1}`).digest("hex")}`;
    // The literal is exactly what the old canonical form wrote; under D5 the same body has no hash at all.
    const segments = JSON.parse(segmentsJson) as RateSchedule["segments"];
    try {
      expect(computeScheduleHash({ version: 1, segments } as RateSchedule)).toBe(scheduleHash);
    } catch (e) {
      expect((e as Error).name).toBe("NonCanonicalValueError");
    }
    getRepos().contributors.publishSchedule({
      scheduleHash,
      version: 1,
      segmentsJson,
      notes: null,
      publishedBy: "0x00000000000000000000000000000000009a1a03",
      publishedAt: "2026-06-01T00:00:00Z",
    });
    const ag = economics.exampleSparePrinter();
    ag.licenses[0]!.requires.payments[0]!.rule = { kind: "percent_by_schedule", scheduleHash, of: "gross", min: null, max: null };
    const royalty = ag.clauses.find((c) => c.clauseId === "kit-royalty")!;
    if (royalty.rule.kind !== "percent" || royalty.rule.rateSource === null) throw new Error("fixture");
    royalty.rule.rateSource.scheduleHash = scheduleHash;
    // The route answers (no 500) with the pin refused at its own clause: reading the legacy row never throws.
    const { status, preview: p } = await preview({ agreement: ag });
    expect(status).toBe(200);
    expect(p.refusals.map((r) => [r.code, r.path])).toEqual([["RATE_UNVERIFIED", ["clause", "kit-royalty", "rateSource"]]]);
  });

  describe("the seam's timing rules, at the server's clock", () => {
    it("an agreement priced more than a day ago cannot be accepted now, and says so", async () => {
      at(AS_OF + 2 * 86_400);
      const { preview: p } = await preview({ agreement: economics.examplePrintAndMail() });
      expect(p.status).toBe("not-acceptable-now");
      expect(p.terms!.timingHoldsNow).toBe(false);
      expect(p.terms!.timing).toBe("It was priced at 2026-09-21 14:13 UTC, more than a day ago, so it must be quoted again before it can be accepted.");
      expect(p.headline.startsWith("It was priced at")).toBe(true);
      expect(p.headline).toContain("As proposed, you pay at most ");
      expect(p.moneyState.note).toContain("cannot be accepted now");
      expect(p.refusals).toEqual([]);
    });

    it("an offer past its deadline cannot be accepted, even when freshly priced", async () => {
      const ag = economics.examplePrintAndMail();
      ag.terms.acceptBy = AS_OF + 3_600;
      at(AS_OF + 7_200);
      const { preview: p } = await preview({ agreement: ag });
      expect(p.status).toBe("not-acceptable-now");
      expect(p.terms!.deadline).toBe("The offer expired at 2026-09-21 15:13 UTC.");
      expect(p.terms!.timing).toBe("This offer expired at 2026-09-21 15:13 UTC, so it can no longer be accepted.");
    });

    it("an agreement priced for a moment still to come cannot be accepted yet", async () => {
      at(AS_OF - 60);
      const { preview: p } = await preview({ agreement: economics.examplePrintAndMail() });
      expect(p.status).toBe("not-acceptable-now");
      expect(p.terms!.timing).toContain("which has not come yet");
    });

    it("a template is dated now, so it stays acceptable a year on (its licenses and pins move with it)", async () => {
      const later = AS_OF + 400 * 86_400;
      at(later);
      for (const t of economics.AGREEMENT_TEMPLATES) {
        const { preview: p } = await preview({ templateId: t.templateId });
        expect([t.templateId, p.status]).toEqual([t.templateId, "compiles"]);
        expect(p.terms!.asOf).toBe(new Date(later * 1000).toISOString());
        expect(p.terms!.deadline).toMatch(/^The offer expires at /);
        expect(p.terms!.timingHoldsNow).toBe(true);
      }
    });
  });

  it("configured forbidden recipients are enforced", async () => {
    const ag = economics.examplePrintAndMail();
    process.env.PCC_FORBIDDEN_RECIPIENTS = ag.parties.find((x) => x.partyId === "courier")!.payTo!;
    const { preview: p } = await preview({ agreement: ag });
    expect(p.refusals.map((r) => r.code)).toContain("FORBIDDEN_RECIPIENT");
  });

  it("astra EC3 M2: a template's bundled schedule is called an example, not a published one, and the preview says it is an example", async () => {
    const { status, preview: p } = await preview({ templateId: "spare-printer" }); // the registry is empty
    expect(status).toBe(200);
    expect(p.rates[0]!.note).toBe("Checked against the template's example schedule, which is not published in PCC's registry.");
    expect(p.rates[0]).toMatchObject({ verified: true, scheduleSource: "example" });
    expect(p.example).toMatchObject({ templateId: "spare-printer" });
  });

  it("astra EC3 M3: an agreement whose deadline is beyond the calendar's range is previewed, never a 500", async () => {
    const ag = economics.examplePrintAndMail();
    ag.terms.acceptBy = Number.MAX_SAFE_INTEGER;
    ag.fee = { feeBps: 235, feeRecipient: TREASURY };
    at(ag.asOf + 60);
    const res = await app.inject({ method: "POST", url: "/api/economics/preview", payload: { agreement: ag, scenarios: [] } });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ preview: Preview }>().preview.terms!.acceptBy).toContain(String(Number.MAX_SAFE_INTEGER));
  });

  it("a missing agreement is 400 and an unknown template 404", async () => {
    expect((await app.inject({ method: "POST", url: "/api/economics/preview", payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/economics/preview", payload: { templateId: "nope" } })).statusCode).toBe(404);
  });

  it("configuredProtocolFee refuses a malformed configuration rather than guessing", () => {
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "235", PCC_PROTOCOL_FEE_RECIPIENT: TREASURY })).toEqual({ feeBps: 235, feeRecipient: TREASURY });
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "0" })).toEqual({ feeBps: 0, feeRecipient: null });
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "235" })).toBeNull(); // no recipient
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "2.35", PCC_PROTOCOL_FEE_RECIPIENT: TREASURY })).toBeNull();
    expect(configuredProtocolFee({ PCC_PROTOCOL_FEE_BPS: "5000", PCC_PROTOCOL_FEE_RECIPIENT: TREASURY })).toBeNull();
    expect(configuredProtocolFee({})).toBeNull();
  });
});
