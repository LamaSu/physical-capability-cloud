import { z } from "zod";
import {
  AmountSchema,
  EconomicAgreementSchema,
  ID_PATTERN,
  IdSchema,
  LicenseRefSchema,
  MAX_AGREEMENT_UNITS,
  compileEconomics,
  normalizeAgreement,
  snapshotJson,
  type Clause,
  type CompileOptions,
  type CompiledEconomics,
  type EconomicAgreement,
  type License,
  type RefusalCode,
} from "../economics/index.js";
import { canonicalize } from "../util/canonical.js";
import {
  ContributionRightsInputSchema,
  resolveContributionRights,
  type ContributionRightsRefusalCode,
} from "./contribution-rights.js";

export const ContributionPayeesInputSchema = z.object({
  base: EconomicAgreementSchema,
  units: z.array(z.object({
    unitRef: IdSchema,
    operator: IdSchema,
    quote: AmountSchema.refine((quote) => quote !== "0", "a unit's quote must be at least 1"),
    rights: ContributionRightsInputSchema,
  }).strict()).min(1).max(MAX_AGREEMENT_UNITS),
  revoked: z.array(LicenseRefSchema).max(64),
}).strict().superRefine(({ base, units }, ctx) => {
  const issue = (message: string, path: (string | number)[]) =>
    ctx.addIssue({ code: "custom", message, path });
  // These checks also run on input whose fields failed validation, so a malformed unitRef is never echoed.
  const name = (unitRef: string): string => ID_PATTERN.test(unitRef) ? unitRef : "(invalid unit id)";
  const operatorName = (operator: string): string => ID_PATTERN.test(operator) ? operator : "(invalid operator id)";
  const subjectName = (subject: string): string => ID_PATTERN.test(subject) ? subject : "(invalid subject)";
  const clauseName = (clauseId: string): string => ID_PATTERN.test(clauseId) ? clauseId : "(invalid clause id)";
  const refName = (ref: string): string => ID_PATTERN.test(ref) ? ref : "(invalid ref)";
  const unitNames = base.units.map(({ unitRef }) => name(unitRef)).join(", ");
  for (const [index, license] of base.licenses.entries()) {
    issue(`base for units ${unitNames} already carries a license for ${subjectName(license.subject)}`, ["base", "licenses", index]);
  }
  const baseRefs = new Set<string>();
  for (const [index, unit] of base.units.entries()) {
    if (baseRefs.has(unit.unitRef)) issue(`duplicate base unit ${name(unit.unitRef)}`, ["base", "units", index]);
    baseRefs.add(unit.unitRef);
    if (unit.components.length > 0) {
      issue(`base unit ${name(unit.unitRef)} already carries components`, ["base", "units", index, "components"]);
    }
  }
  for (const [index, clause] of base.clauses.entries()) {
    if (clause.underLicense !== null) {
      issue(`base for units ${unitNames} already carries license clause ${clauseName(clause.clauseId)}`, ["base", "clauses", index, "underLicense"]);
    }
    if (clause.rule.kind === "residual") {
      issue(`base for units ${unitNames} already carries residual ${clauseName(clause.clauseId)}`, ["base", "clauses", index, "rule"]);
    }
  }
  if (base.use.modifies.length > 0) {
    issue(`base already modifies contributions ${base.use.modifies.map(refName).join(", ")}`, ["base", "use", "modifies"]);
  }
  const listed = new Set<string>();
  const parties = new Set(base.parties.map(({ partyId }) => partyId));
  for (const [index, unit] of units.entries()) {
    if (!baseRefs.has(unit.unitRef)) issue(`unlisted base unit ${name(unit.unitRef)}`, ["units", index, "unitRef"]);
    if (listed.has(unit.unitRef)) issue(`duplicate unit ${name(unit.unitRef)}`, ["units", index, "unitRef"]);
    listed.add(unit.unitRef);
    if (!parties.has(unit.operator)) issue(`unit ${name(unit.unitRef)} names unknown operator ${operatorName(unit.operator)}`, ["units", index, "operator"]);
  }
  for (const [index, unit] of base.units.entries()) {
    if (!listed.has(unit.unitRef)) issue(`base unit ${name(unit.unitRef)} has no contribution graph`, ["base", "units", index]);
  }
});

export type ContributionPayeesInput = z.infer<typeof ContributionPayeesInputSchema>;
export type ContributionPayeesRefusalCode = RefusalCode | ContributionRightsRefusalCode
  | "CONTRIBUTION_LICENSE_DUPLICATE"
  | "CONTRIBUTION_LICENSE_REVOKED"
  | "CONTRIBUTION_INVOCATION_REPLAYED"
  | "CONTRIBUTION_ID_INVALID"
  | "CONTRIBUTION_TERMS_UNSUPPORTED"
  | "CONTRIBUTION_CLAUSES_EXCEEDED"
  | "CONTRIBUTION_LICENSES_EXCEEDED"
  | "CONTRIBUTION_SPLITS_EXCEEDED"
  | "CONTRIBUTION_COMPILE_FAILED"
  | "OPERATOR_BELOW_QUOTE";

export interface ContributionPayeesRefusal {
  code: ContributionPayeesRefusalCode;
  message: string;
  path: string[];
  /** The unit the refusal came from, when it came from exactly one unit's input or contribution graph. */
  unitRef?: string;
}

export interface ContributionGrant {
  ref: string;
  licenseId: string;
  version: number;
}

/** One unit's own evidence for a contribution, taken from that unit's resolved graph only. */
export interface ContributionUnitEvidence {
  unitRef: string;
  /** The component uses this unit was compiled with: "1" for its root, else its distinct invocation count. */
  uses: string;
  /** Each parent that reached the contribution in this unit, sorted, with the invocation ids it made. */
  edges: Array<{ from: string; invocations: string[] }>;
}

export interface ContributionPayeeTrail {
  clauseId: string;
  ref: string;
  licenseId: string;
  version: number;
  /** Union over all units of the parents that reach `ref`. */
  via: string[];
  /** Union over all units of the invocation ids proving use of `ref`. */
  invocations: string[];
  /** The sorted unitRefs whose contribution graph reaches `ref`. */
  units: string[];
  /** Per unit, sorted by unitRef: the evidence that unit alone contributes to this clause's amount. */
  perUnit: ContributionUnitEvidence[];
}

export type ContributionPayeesResult = {
  ok: true;
  agreement: EconomicAgreement;
  compiled: CompiledEconomics;
  grants: ContributionGrant[];
  trail: ContributionPayeeTrail[];
} | { ok: false; refusals: ContributionPayeesRefusal[] };

type Refused = Extract<ContributionPayeesResult, { ok: false }>;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const licenseKey = (pin: { licenseId: string; version: number }): string => `${pin.licenseId}\0${pin.version}`;

/** The agreement schema's clause, license and split limits, read from the schema itself so they cannot drift apart. */
const MAX_AGREEMENT_CLAUSES: number = EconomicAgreementSchema.shape.clauses._def.maxLength?.value ?? Number.POSITIVE_INFINITY;
const MAX_AGREEMENT_LICENSES: number = EconomicAgreementSchema.shape.licenses._def.maxLength?.value ?? Number.POSITIVE_INFINITY;
const MAX_AGREEMENT_SPLITS: number = EconomicAgreementSchema.shape.splits._def.maxLength?.value ?? Number.POSITIVE_INFINITY;

function refuse(code: ContributionPayeesRefusalCode, message: string, path: string[]): Refused {
  return { ok: false, refusals: [{ code, message, path }] };
}

/**
 * The unit an input issue belongs to, read from a possibly malformed input. Only an issue under
 * `units/<index>` or `base/units/<index or unitRef>` belongs to a unit; issues anywhere else
 * (base clauses, licenses, use, revoked pins, ...) belong to the input as a whole and name no unit.
 * A unitRef that does not match ID_PATTERN is untrusted text and is never returned, so no unit is named.
 */
function inputUnit(value: unknown, path: (string | number)[]): string | undefined {
  const input = value as Partial<ContributionPayeesInput> | null;
  const at = path[0] === "units" ? { list: input?.units, key: path[1] }
    : path[0] === "base" && path[1] === "units" ? { list: input?.base?.units, key: path[2] }
    : null;
  if (at === null) return undefined;
  const ref = typeof at.key === "string" ? at.key
    : typeof at.key === "number" && Array.isArray(at.list) ? (at.list[at.key] as { unitRef?: unknown } | undefined)?.unitRef : undefined;
  return typeof ref === "string" && ID_PATTERN.test(ref) ? ref : undefined;
}

/**
 * Derive one clause per reached license requirement, then let the economics compiler
 * determine every exact payment. Graph evidence supplies component counts, never money.
 * Both the graph resolver's and the economics compiler's refusals are returned intact;
 * a resolver refusal additionally carries the `unitRef` whose graph it came from.
 *
 * This function does not verify recipient addresses, license bodies, revocations, invocation
 * ids, the fee or the quote: all of them come from the caller, and are only checked here for
 * internal consistency. The result therefore authorizes no payment until `netSplitterFor`
 * (economics/bind.ts) binds `result.agreement` against the server's registry licenses and
 * parties, its fee, and its view of each unit.
 *
 * `revoked` must be the license registry's current list of withdrawn license versions; otherwise the caller must require an anchor for every reached contribution when it binds.
 *
 * The license bodies in `result.agreement` are emitted verbatim, each as the input supplied it (the
 * first copy in unitRef order), with every array inside it in its given order, so the verbatim
 * comparison `netSplitterFor` makes against the registry's copies holds. Copies are normalized only
 * internally, to check for conflicts, duplicates and revocations, to count and to compile.
 *
 * The `composite` and `modifies` use flags are merged across all units of the deal: a dependency
 * composed or modified in any unit marks the whole agreement's use. This is stricter than a per-unit
 * use and can refuse a license, but never makes a unit pay more.
 *
 * A per_use requirement is supported only when it is priced per use of the license's own subject,
 * and that subject is not the unit's root; every other per_use refuses CONTRIBUTION_TERMS_UNSUPPORTED.
 *
 * Each unit's quote must be at least 1. As an early refusal only, every payout of a unit to its
 * operator's payout address (the residual and any other payment to that address) is summed and
 * checked here against the caller's quote, as at binding. The operator floor that counts is the one
 * `netSplitterFor` enforces against the server's quote.
 */
export function compileContributionPayees(input: unknown, options: CompileOptions): ContributionPayeesResult {
  try {
    const snapshot = snapshotJson(input, { canonical: true });
    if (!snapshot.ok) return refuse("CONTRIBUTION_INPUT_INVALID", snapshot.reason, []);
    const parsed = ContributionPayeesInputSchema.safeParse(snapshot.value);
    if (!parsed.success) {
      return {
        ok: false,
        refusals: parsed.error.issues.map((issue): ContributionPayeesRefusal => {
          const unitRef = inputUnit(snapshot.value, issue.path);
          return {
            code: "CONTRIBUTION_INPUT_INVALID",
            message: `${unitRef === undefined ? "contribution input" : `unit ${unitRef}`}: ${issue.message}`,
            path: issue.path.map(String),
            ...(unitRef === undefined ? {} : { unitRef }),
          };
        }),
      };
    }
    const { base, revoked } = parsed.data;
    const units = [...parsed.data.units].sort((a, b) => compare(a.unitRef, b.unitRef));
    const resolvedUnits: Array<{
      unit: typeof units[number];
      rights: Extract<ReturnType<typeof resolveContributionRights>, { ok: true }>;
    }> = [];
    for (const unit of units) {
      const rights = resolveContributionRights(unit.rights);
      if (!rights.ok) {
        return { ok: false, refusals: rights.refusals.map((refusal) => ({ ...refusal, unitRef: unit.unitRef })) };
      }
      resolvedUnits.push({ unit, rights });
    }
    // A proven use belongs to one unit per contribution across the entire deal.
    const invocationUnits = new Map<string, Map<string, string>>();
    for (const { unit, rights } of resolvedUnits) {
      for (const contribution of rights.contributions) {
        let seen = invocationUnits.get(contribution.ref);
        if (!seen) {
          seen = new Map();
          invocationUnits.set(contribution.ref, seen);
        }
        for (const id of contribution.invocations) {
          const previousUnit = seen.get(id);
          if (previousUnit !== undefined && previousUnit !== unit.unitRef) {
            return refuse("CONTRIBUTION_INVOCATION_REPLAYED", `contribution ${contribution.ref} invocation ${id} is reused in units ${previousUnit} and ${unit.unitRef}`, ["contribution", contribution.ref, "invocation", id]);
          }
          seen.set(id, unit.unitRef);
        }
      }
    }

    const components = new Map<string, EconomicAgreement["units"][number]["components"]>();
    const evidence = new Map<string, {
      via: Set<string>;
      invocations: Set<string>;
      units: Set<string>;
      perUnit: ContributionUnitEvidence[];
    }>();
    const reached: License[] = [];
    const modifies = new Set<string>();
    let composite = base.use.composite;
    for (const { unit, rights } of resolvedUnits) {
      composite ||= rights.composite;
      for (const ref of rights.modifies) modifies.add(ref);
      const usesOf = (contribution: typeof rights.contributions[number]): string =>
        contribution.ref === unit.rights.root ? "1" : String(contribution.invocations.length);
      components.set(unit.unitRef, rights.contributions.map((contribution) => ({
        ref: contribution.ref,
        uses: usesOf(contribution),
      })));
      for (const contribution of rights.contributions) {
        for (const requirement of contribution.license.requires.payments) {
          const rule = requirement.rule;
          // A per-use charge counts only the license's own subject, which is never the root (priced once).
          const ownPerUse = rule.kind === "per_use" && "component" in rule.per
            && rule.per.component === contribution.ref && contribution.ref !== unit.rights.root;
          if (rule.kind === "percent_by_schedule" || (rule.kind === "per_use" && !ownPerUse)) {
            return refuse("CONTRIBUTION_TERMS_UNSUPPORTED", `unsupported payment terms for ${contribution.ref} in unit ${unit.unitRef}`, ["unit", unit.unitRef, "contribution", contribution.ref]);
          }
        }
        reached.push(contribution.license);
        let entry = evidence.get(contribution.ref);
        if (!entry) {
          entry = { via: new Set(), invocations: new Set(), units: new Set(), perUnit: [] };
          evidence.set(contribution.ref, entry);
        }
        for (const incoming of contribution.incoming) entry.via.add(incoming.from);
        for (const id of contribution.invocations) entry.invocations.add(id);
        entry.units.add(unit.unitRef);
        // Units are visited in unitRef order and each reaches a contribution once, so this stays sorted.
        entry.perUnit.push({
          unitRef: unit.unitRef,
          uses: usesOf(contribution),
          edges: contribution.incoming.map(({ from, invocations }) => ({ from, invocations: [...invocations] })),
        });
      }
    }

    // Visit pins in normalizeAgreement's license order; the sort is stable, so copies of one pin stay in unitRef order.
    const ordered = [...reached].sort((a, b) => compare(a.licenseId, b.licenseId) || a.version - b.version);
    // Normalize full bodies, including authority, so ordering never creates a false conflict. `ordered` is
    // already in normalizeAgreement's order, so each normalized copy stays at the index of its verbatim body.
    const normalized = normalizeAgreement({ ...base, licenses: ordered }).licenses;
    // `license` is the normalized copy, used for every check and clause; `verbatim` is the first copy as given.
    const licenses = new Map<string, { license: License; body: string; verbatim: License }>();
    const subjects = new Map<string, string>();
    const revokedPins = new Set(revoked.map(licenseKey));
    for (const [index, license] of normalized.entries()) {
      const key = licenseKey(license);
      const verbatim = ordered[index]!;
      if (licenseKey(verbatim) !== key) throw new Error("license normalization changed the order of pins");
      const body = canonicalize(license);
      const previous = licenses.get(key);
      if (previous && previous.body !== body) {
        return refuse("CONTRIBUTION_LICENSE_CONFLICT", `different license bodies for ${license.subject} at ${license.licenseId}@${license.version}`, ["contribution", license.subject, "license"]);
      }
      if (subjects.has(license.subject) && subjects.get(license.subject) !== key) {
        return refuse("CONTRIBUTION_LICENSE_DUPLICATE", `two license pins cover ${license.subject}`, ["contribution", license.subject, "license"]);
      }
      if (revokedPins.has(key)) {
        return refuse("CONTRIBUTION_LICENSE_REVOKED", `revoked license for ${license.subject}: ${license.licenseId}@${license.version}`, ["contribution", license.subject, "license"]);
      }
      // A later copy has the same normalized body, so keeping the first changes no check or clause.
      if (!previous) licenses.set(key, { license, body, verbatim });
      subjects.set(license.subject, key);
    }

    // Count every license, split and clause this would emit before emitting any, so an oversized deal
    // refuses by name rather than with the economics compiler's generic SCHEMA_INVALID.
    if (licenses.size > MAX_AGREEMENT_LICENSES) {
      return refuse(
        "CONTRIBUTION_LICENSES_EXCEEDED",
        `the agreement would carry ${licenses.size} licenses, above the limit of ${MAX_AGREEMENT_LICENSES}`,
        ["licenses"],
      );
    }
    let requirementCount = 0;
    let distributionCount = 0;
    for (const { license } of licenses.values()) {
      requirementCount += license.requires.payments.length;
      for (const requirement of license.requires.payments) if ("distribution" in requirement.payee) distributionCount += 1;
    }
    const splitCount = base.splits.length + distributionCount;
    if (splitCount > MAX_AGREEMENT_SPLITS) {
      return refuse(
        "CONTRIBUTION_SPLITS_EXCEEDED",
        `the agreement would carry ${splitCount} splits (${base.splits.length} base, ${distributionCount} license distribution), above the limit of ${MAX_AGREEMENT_SPLITS}`,
        ["splits"],
      );
    }
    const clauseCount = base.clauses.length + units.length + requirementCount;
    if (clauseCount > MAX_AGREEMENT_CLAUSES) {
      return refuse(
        "CONTRIBUTION_CLAUSES_EXCEEDED",
        `the agreement would carry ${clauseCount} clauses (${base.clauses.length} base, ${units.length} operator, ${requirementCount} license requirement), above the limit of ${MAX_AGREEMENT_CLAUSES}`,
        ["clauses"],
      );
    }

    const clauses = [...base.clauses];
    const splits = [...base.splits];
    const clauseIds = new Set(clauses.map(({ clauseId }) => clauseId));
    const splitIds = new Set(splits.map(({ splitId }) => splitId));
    const reserve = (id: string, ids: Set<string>, ref: string): Refused | null => {
      if (!ID_PATTERN.test(id) || ids.has(id)) {
        return refuse("CONTRIBUTION_ID_INVALID", `invalid or colliding generated id ${id} for ${ref}`, ["contribution-or-unit", ref, "id", id]);
      }
      ids.add(id);
      return null;
    };
    for (const unit of units) {
      const clauseId = `operator/${unit.unitRef}`;
      const invalid = reserve(clauseId, clauseIds, unit.unitRef);
      if (invalid) return invalid;
      clauses.push({
        clauseId,
        label: `Operator for ${unit.unitRef}`,
        role: "operator",
        to: { party: unit.operator },
        subject: null,
        appliesTo: { units: [unit.unitRef] },
        underLicense: null,
        rule: { kind: "residual" },
      });
    }
    const grants: ContributionGrant[] = [];
    const trail: ContributionPayeeTrail[] = [];
    for (const { license } of licenses.values()) {
      const pin = { licenseId: license.licenseId, version: license.version };
      if (license.requires.payments.length === 0) grants.push({ ref: license.subject, ...pin });
      for (const requirement of license.requires.payments) {
        const clauseId = `${license.licenseId}@${license.version}/${requirement.requirementId}`;
        const invalid = reserve(clauseId, clauseIds, license.subject);
        if (invalid) return invalid;
        // Schedule requirements were refused above, without inventing a pinned rate.
        if (requirement.rule.kind === "percent_by_schedule") {
          return refuse("CONTRIBUTION_TERMS_UNSUPPORTED", `unsupported payment terms for ${license.subject}`, ["contribution", license.subject]);
        }
        let to: Clause["to"] = { party: license.licensor };
        if ("distribution" in requirement.payee) {
          const splitId = `${clauseId}/split`;
          const invalidSplit = reserve(splitId, splitIds, license.subject);
          if (invalidSplit) return invalidSplit;
          splits.push({
            splitId,
            label: `Distribution for ${license.subject}`,
            members: requirement.payee.distribution.map(({ party, weight, role, subject }) => ({
              to: { party }, weight, role, subject,
            })),
          });
          to = { split: splitId };
        }
        clauses.push({
          clauseId,
          label: `Contribution ${license.subject}`,
          subject: license.subject,
          role: requirement.role,
          underLicense: pin,
          rule: requirement.rule,
          appliesTo: requirement.per === "using-unit"
            ? { usingComponent: license.subject } : { oncePerAgreementUsing: license.subject },
          to,
        });
        const entry = evidence.get(license.subject)!;
        trail.push({
          clauseId,
          ref: license.subject,
          ...pin,
          via: [...entry.via].sort(compare),
          invocations: [...entry.invocations].sort(compare),
          units: [...entry.units].sort(compare),
          perUnit: entry.perUnit.map(({ unitRef, uses, edges }) => ({
            unitRef,
            uses,
            edges: edges.map(({ from, invocations }) => ({ from, invocations: [...invocations] })),
          })),
        });
      }
    }
    const normalizedAgreement = normalizeAgreement({
      ...base,
      units: base.units.map((unit) => ({ ...unit, components: components.get(unit.unitRef)! })),
      licenses: [...licenses.values()].map(({ license }) => license),
      clauses,
      splits,
      use: { ...base.use, composite, modifies: [...modifies].sort(compare) },
    });
    // Emit each license body exactly as supplied, in the normalized agreement's license order. Hashing
    // normalizes on its own, so the agreement's hashes are those of the normalized bodies.
    const agreement: EconomicAgreement = {
      ...normalizedAgreement,
      licenses: normalizedAgreement.licenses.map((license) => structuredClone(licenses.get(licenseKey(license))!.verbatim)),
    };
    const compiled = compileEconomics(agreement, options);
    if (!compiled.ok) return compiled;
    const refusals: ContributionPayeesRefusal[] = [];
    for (const unit of units) {
      const quote = BigInt(unit.quote);
      const floor = quote - quote * BigInt(agreement.fee.feeBps) / 10000n;
      // As netSplitterFor does: every payout of the unit to the operator's address counts, not only its residual.
      const payTo = agreement.parties.find(({ partyId }) => partyId === unit.operator)?.payTo ?? null;
      const recipient = payTo === null ? null : payTo.toLowerCase();
      const toOperator = compiled.units.find(({ unitRef }) => unitRef === unit.unitRef)!.payouts
        .filter((payout) => payout.recipient === recipient)
        .reduce((sum, payout) => sum + BigInt(payout.amount), 0n);
      if (toOperator < floor) {
        refusals.push({ code: "OPERATOR_BELOW_QUOTE", message: `operator payouts for unit ${unit.unitRef} total ${toOperator}, below quote floor ${floor}`, path: ["unit", unit.unitRef, "operator"] });
      }
    }
    if (refusals.length > 0) return { ok: false, refusals };
    return { ok: true, agreement, compiled, grants, trail: trail.sort((a, b) => compare(a.clauseId, b.clauseId)) };
  } catch {
    // Input that is not plain JSON data is refused above, by the snapshot; reaching here means a step
    // of this compilation itself failed, so nothing is blamed on the caller's data.
    return refuse("CONTRIBUTION_COMPILE_FAILED", "compiling contribution payees failed unexpectedly; no agreement was produced", []);
  }
}
