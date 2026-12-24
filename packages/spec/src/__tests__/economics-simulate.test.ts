/**
 * simulateEconomics — "show multiple revenue/cost/failure scenarios before deployment" (product pack §9).
 * The simulator runs the same compiler; these tests pin the escrow outcome rules it applies.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileEconomics } from "../economics/compile.js";
import { AGREEMENT_TEMPLATES, exampleDeckMilestones, examplePrintAndMail } from "../economics/examples.js";
import { simulateEconomics, type UnitOutcome } from "../economics/simulate.js";

describe("simulateEconomics", () => {
  const deck = exampleDeckMilestones();
  /** Every deck unit's outcome stated: released unless named otherwise. */
  const deckOutcomes = (except: Record<string, UnitOutcome> = {}) => deck.units.map((u) => ({ unitRef: u.unitRef, outcome: except[u.unitRef] ?? "released" }));

  it("all steps released: everyone is paid what the compile says, and the payer spends the full price", () => {
    const [r] = simulateEconomics(deck, [{ scenarioId: "all-good", label: "Every step done", grossOverrides: [], usesOverrides: [], outcomes: deckOutcomes() }]);
    if (!r!.ok) throw new Error(JSON.stringify(r));
    expect(r!.payer).toEqual({ partyId: "homeowner", spent: "8000000000", refunded: "0", reserved: "0" });
    expect(r!.fee).toEqual({ paid: "188000000", recipient: "0xfee0000000000000000000000000000000000fee" });
    expect(r!.paid).toEqual([
      { partyId: "contractor", amount: "3673600000" }, // 181.2 + 3058.85 + 433.55 (USD)
      { partyId: "designer", amount: "600000000" },
      { partyId: "inspector", amount: "250000000" },
      { partyId: "insurer", amount: "78000000" },
      { partyId: "lumber", amount: "3210400000" },
    ]);
  });

  it("the build step fails: its $6,500 comes back to the homeowner; nobody on that step is paid", () => {
    const [r] = simulateEconomics(deck, [
      { scenarioId: "build-fails", label: "Build fails", grossOverrides: [], usesOverrides: [], outcomes: deckOutcomes({ "m2-build": "refunded" }) },
    ]);
    if (!r!.ok) throw new Error(JSON.stringify(r));
    expect(r!.payer).toEqual({ partyId: "homeowner", spent: "1500000000", refunded: "6500000000", reserved: "0" });
    expect(r!.paid.map((p) => p.partyId)).toEqual(["contractor", "designer", "inspector"]);
    expect(r!.paid.find((p) => p.partyId === "contractor")!.amount).toBe("614750000"); // 181.2 + 433.55
    expect(r!.fee.paid).toBe("35250000"); // no fee on a refunded step
  });

  it("an inspection still pending keeps its money reserved, not paid", () => {
    const [r] = simulateEconomics(deck, [
      { scenarioId: "waiting", label: "Waiting on the inspector", grossOverrides: [], usesOverrides: [], outcomes: deckOutcomes({ "m3-inspect": "pending" }) },
    ]);
    if (!r!.ok) throw new Error(JSON.stringify(r));
    expect(r!.payer.reserved).toBe("700000000");
    expect(r!.paid.find((p) => p.partyId === "inspector")).toBeUndefined();
  });

  it("a lower price that no longer covers the lumber is shown as unfundable, with the compiler's reason", () => {
    const [r] = simulateEconomics(deck, [
      { scenarioId: "cheap", label: "Build at $3,000", grossOverrides: [{ unitRef: "m2-build", gross: "3000000000" }], usesOverrides: [], outcomes: [] },
    ]);
    expect(r!.ok).toBe(false);
    if (!r!.ok) expect(r!.refusals.map((x) => [x.code, x.path.join("/")])).toEqual([["OVER_ALLOCATED", "unit/m2-build"]]);
  });

  it("if the address check does not run, the inventor is not paid and the step's margin grows by exactly the fee", () => {
    const mail = examplePrintAndMail();
    const mailReleased = mail.units.map((u) => ({ unitRef: u.unitRef, outcome: "released" as const }));
    const [ran, skipped] = simulateEconomics(mail, [
      { scenarioId: "ran", label: "Address check runs", grossOverrides: [], usesOverrides: [], outcomes: mailReleased },
      { scenarioId: "skipped", label: "Address check skipped", grossOverrides: [], usesOverrides: [{ unitRef: "b-mail", ref: "method:address-verify@1", uses: "0" }], outcomes: mailReleased },
    ]);
    if (!ran!.ok || !skipped!.ok) throw new Error("both scenarios should compile");
    const orbit = (s: typeof ran) => BigInt((s as { paid: { partyId: string; amount: string }[] }).paid.find((p) => p.partyId === "orbit")!.amount);
    expect(orbit(skipped) - orbit(ran)).toBe(250000n);
    expect(skipped!.paid.find((p) => p.partyId === "inventor")).toBeUndefined();
    expect(skipped!.agreementHash).not.toBe(ran!.agreementHash); // a different plan is a different agreement
  });

  it("scenarios that name unknown units, or are malformed, are refused on their own", () => {
    const [unknown, malformed] = simulateEconomics(deck, [
      { scenarioId: "typo", label: "Typo", grossOverrides: [], usesOverrides: [], outcomes: [{ unitRef: "m9-nope", outcome: "refunded" }] },
      { scenarioId: "bad", label: "Bad", grossOverrides: [], outcomes: [] },
    ]);
    expect(unknown!.ok).toBe(false);
    expect(malformed!.ok).toBe(false);
  });
});

describe("a scenario states every unit's outcome (§7)", () => {
  const deck = exampleDeckMilestones();
  const scenario = (scenarioId: string, outcomes: Array<{ unitRef: string; outcome: UnitOutcome }>, grossOverrides: Array<{ unitRef: string; gross: string }> = []) => ({
    scenarioId,
    label: scenarioId,
    grossOverrides,
    usesOverrides: [],
    outcomes,
  });

  it("no outcomes: one OUTCOME_MISSING per unit, in byte order of unitRef, and no amounts at all", () => {
    const reversed = exampleDeckMilestones();
    reversed.units.reverse(); // the agreement's own order does not decide the refusals' order
    for (const ag of [deck, reversed]) {
      const [r] = simulateEconomics(ag, [scenario("unstated", [])]);
      expect(r!.ok).toBe(false);
      expect(Object.keys(r!).sort()).toEqual(["label", "ok", "refusals", "scenarioId"]);
      for (const key of ["units", "paid", "payer", "fee", "agreementHash"]) expect(r).not.toHaveProperty(key);
      if (r!.ok) throw new Error("expected a refusal");
      expect(r!.refusals.map((x) => [x.code, x.path])).toEqual([
        ["OUTCOME_MISSING", ["scenario", "unstated", "m1-design"]],
        ["OUTCOME_MISSING", ["scenario", "unstated", "m2-build"]],
        ["OUTCOME_MISSING", ["scenario", "unstated", "m3-inspect"]],
      ]);
    }
  });

  it("two units given out of order and one left out: exactly one refusal, naming the missing unit", () => {
    const [r] = simulateEconomics(deck, [
      scenario("partial", [
        { unitRef: "m3-inspect", outcome: "pending" },
        { unitRef: "m1-design", outcome: "released" },
      ]),
    ]);
    if (r!.ok) throw new Error("expected a refusal");
    expect(r!.refusals).toEqual([
      { code: "OUTCOME_MISSING", message: 'scenario does not state the outcome of unit "m2-build"', path: ["scenario", "partial", "m2-build"] },
    ]);
  });

  it("an unknown unit together with a missing unit: only the UNKNOWN_REFERENCE refusal", () => {
    const [r] = simulateEconomics(deck, [scenario("typo", [{ unitRef: "m9-nope", outcome: "refunded" }])]);
    expect(r).toEqual({
      scenarioId: "typo",
      label: "typo",
      ok: false,
      refusals: [{ code: "UNKNOWN_REFERENCE", message: 'scenario sets an outcome for unknown unit "m9-nope"', path: ["scenario", "typo", "m9-nope"] }],
    });
  });

  it("a price the compiler refuses, with outcomes missing: only the compiler's refusals", () => {
    const cheap = exampleDeckMilestones();
    cheap.units.find((u) => u.unitRef === "m2-build")!.gross = "3000000000";
    const compiled = compileEconomics(cheap);
    if (compiled.ok) throw new Error("fixture: the cheaper build must be refused");
    const [r] = simulateEconomics(deck, [scenario("cheap", [], [{ unitRef: "m2-build", gross: "3000000000" }])]);
    expect(r).toEqual({ scenarioId: "cheap", label: "cheap", ok: false, refusals: compiled.refusals });
    if (!r!.ok) expect(r!.refusals.map((x) => x.code)).not.toContain("OUTCOME_MISSING");
  });

  // Generated on master before OUTCOME_MISSING existed: every template, the gateway's default what-ifs
  // with every outcome written out, and every outcome combination of the first min(3, n) units.
  const fixtureText = readFileSync(new URL("./__fixtures__/economics-simulate-vectors.json", import.meta.url), "utf8");
  type Vector = { templateId: string; kind: "defaults" | "combinations"; scenarios: unknown[]; results: unknown[] };
  const vectors = JSON.parse(fixtureText) as Vector[];
  const templateOf = (id: string) => {
    const t = AGREEMENT_TEMPLATES.find((x) => x.templateId === id);
    if (t === undefined) throw new Error(`fixture names unknown template ${id}`);
    return t;
  };

  it("complete scenarios reproduce every vector byte for byte", () => {
    expect(vectors.map((v) => `${v.templateId}/${v.kind}`)).toEqual(AGREEMENT_TEMPLATES.flatMap((t) => [`${t.templateId}/defaults`, `${t.templateId}/combinations`]));
    const replayed = vectors.map((v) => {
      const t = templateOf(v.templateId);
      const results = simulateEconomics(t.build(), v.scenarios, t.compileOptions);
      expect(JSON.stringify(results), `${v.templateId}/${v.kind}`).toBe(JSON.stringify(v.results));
      return { templateId: v.templateId, kind: v.kind, scenarios: v.scenarios, results };
    });
    expect(JSON.stringify(replayed)).toBe(fixtureText);
  });

  it("totals hold for every template and every outcome combination", () => {
    const combos = vectors.filter((v) => v.kind === "combinations");
    expect(combos).toHaveLength(AGREEMENT_TEMPLATES.length);
    for (const v of combos) {
      const t = templateOf(v.templateId);
      const ag = t.build();
      expect(v.scenarios).toHaveLength(3 ** Math.min(3, ag.units.length));
      const compiled = compileEconomics(ag, t.compileOptions);
      if (!compiled.ok) throw new Error(`${v.templateId}: ${JSON.stringify(compiled.refusals)}`);
      for (const u of compiled.units) {
        const attributed = u.legs.flatMap((l) => l.attribution).reduce((acc, x) => acc + BigInt(x.amount), 0n);
        expect(BigInt(u.fee) + attributed, `${v.templateId}/${u.unitRef}`).toBe(BigInt(u.gross));
      }
      const results = simulateEconomics(ag, v.scenarios, t.compileOptions);
      for (const r of results) {
        if (!r.ok) throw new Error(`${v.templateId}: ${JSON.stringify(r)}`);
        const gross = r.units.reduce((acc, u) => acc + BigInt(u.gross), 0n);
        const paid = r.paid.reduce((acc, p) => acc + BigInt(p.amount), 0n);
        expect(BigInt(r.payer.spent) + BigInt(r.payer.refunded) + BigInt(r.payer.reserved), `${v.templateId}/${r.scenarioId}`).toBe(gross);
        expect(BigInt(r.fee.paid) + paid, `${v.templateId}/${r.scenarioId}`).toBe(BigInt(r.payer.spent));
      }
    }
  });
});
