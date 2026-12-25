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
    quote: AmountSchema,
    rights: ContributionRightsInputSchema,
  }).strict()).min(1).max(MAX_AGREEMENT_UNITS),
  revoked: z.array(LicenseRefSchema).max(64),
}).strict().superRefine(({ base, units }, ctx) => {
  const issue = (message: string, path: (string | number)[]) =>
    ctx.addIssue({ code: "custom", message, path });
  const unitNames = base.units.map(({ unitRef }) => unitRef).join(", ");
  for (const [index, license] of base.licenses.entries()) {
    issue(`base for units ${unitNames} already carries a license for ${license.subject}`, ["base", "licenses", index]);
  }
  const baseRefs = new Set<string>();
  for (const [index, unit] of base.units.entries()) {
    if (baseRefs.has(unit.unitRef)) issue(`duplicate base unit ${unit.unitRef}`, ["base", "units", index]);
    baseRefs.add(unit.unitRef);
    if (unit.components.length > 0) {
      issue(`base unit ${unit.unitRef} already carries components`, ["base", "units", index, "components"]);
    }
  }
  for (const [index, clause] of base.clauses.entries()) {
    if (clause.underLicense !== null) {
      issue(`base for units ${unitNames} already carries license clause ${clause.clauseId}`, ["base", "clauses", index, "underLicense"]);
    }
    if (clause.rule.kind === "residual") {
      issue(`base for units ${unitNames} already carries residual ${clause.clauseId}`, ["base", "clauses", index, "rule"]);
    }
  }
  if (base.use.modifies.length > 0) {
    issue(`base already modifies contributions ${base.use.modifies.join(", ")}`, ["base", "use", "modifies"]);
  }
  const listed = new Set<string>();
  const parties = new Set(base.parties.map(({ partyId }) => partyId));
  for (const [index, unit] of units.entries()) {
    if (!baseRefs.has(unit.unitRef)) issue(`unlisted base unit ${unit.unitRef}`, ["units", index, "unitRef"]);
    if (listed.has(unit.unitRef)) issue(`duplicate unit ${unit.unitRef}`, ["units", index, "unitRef"]);
    listed.add(unit.unitRef);
    if (!parties.has(unit.operator)) issue(`unit ${unit.unitRef} names unknown operator ${unit.operator}`, ["units", index, "operator"]);
  }
  for (const ref of baseRefs) {
    if (!listed.has(ref)) issue(`base unit ${ref} has no contribution graph`, ["base", "units", ref]);
  }
});

export type ContributionPayeesInput = z.infer<typeof ContributionPayeesInputSchema>;
export type ContributionPayeesRefusalCode = RefusalCode | ContributionRightsRefusalCode
  | "CONTRIBUTION_LICENSE_DUPLICATE"
  | "CONTRIBUTION_LICENSE_REVOKED"
  | "CONTRIBUTION_INVOCATION_REPLAYED"
  | "CONTRIBUTION_ID_INVALID"
  | "CONTRIBUTION_TERMS_UNSUPPORTED"
  | "OPERATOR_BELOW_QUOTE";

export interface ContributionPayeesRefusal {
  code: ContributionPayeesRefusalCode;
  message: string;
  path: string[];
}

export interface ContributionGrant {
  ref: string;
  licenseId: string;
  version: number;
}

export interface ContributionPayeeTrail {
  clauseId: string;
  ref: string;
  via: string[];
  invocations: string[];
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

function refuse(code: ContributionPayeesRefusalCode, message: string, path: string[]): Refused {
  return { ok: false, refusals: [{ code, message, path }] };
}

/** Name a known unit even when a malformed input cannot pass the complete schema. */
function inputContext(value: unknown, path: (string | number)[]): string {
  const input = value as Partial<ContributionPayeesInput> | null;
  const index = typeof path[1] === "number" ? path[1] : 0;
  const baseIndex = typeof path[2] === "number" ? path[2] : 0;
  const ref = path[0] === "units" ? input?.units?.[index]?.unitRef
    : input?.base?.units?.[baseIndex]?.unitRef;
  const fallback = input?.base?.units?.[0]?.unitRef ?? input?.units?.[0]?.unitRef;
  return typeof ref === "string" ? `unit ${ref}`
    : typeof fallback === "string" ? `unit ${fallback}` : "contribution input";
}

/**
 * Derive one clause per reached license requirement, then let the economics compiler
 * determine every exact payment. Graph evidence supplies component counts, never money.
 * Both the graph resolver's and the economics compiler's refusals are returned intact.
 */
export function compileContributionPayees(input: unknown, options: CompileOptions): ContributionPayeesResult {
  try {
    const snapshot = snapshotJson(input, { canonical: true });
    if (!snapshot.ok) return refuse("CONTRIBUTION_INPUT_INVALID", snapshot.reason, ["units"]);
    const parsed = ContributionPayeesInputSchema.safeParse(snapshot.value);
    if (!parsed.success) {
      return {
        ok: false,
        refusals: parsed.error.issues.map((issue) => ({
          code: "CONTRIBUTION_INPUT_INVALID",
          message: `${inputContext(snapshot.value, issue.path)}: ${issue.message}`,
          path: issue.path.map(String),
        })),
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
      if (!rights.ok) return rights;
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
    const evidence = new Map<string, { via: Set<string>; invocations: Set<string> }>();
    const reached: License[] = [];
    const modifies = new Set<string>();
    let composite = base.use.composite;
    for (const { unit, rights } of resolvedUnits) {
      composite ||= rights.composite;
      for (const ref of rights.modifies) modifies.add(ref);
      components.set(unit.unitRef, rights.contributions.map((contribution) => ({
        ref: contribution.ref,
        uses: contribution.ref === unit.rights.root ? "1" : String(contribution.invocations.length),
      })));
      for (const contribution of rights.contributions) {
        for (const requirement of contribution.license.requires.payments) {
          const rule = requirement.rule;
          if (rule.kind === "percent_by_schedule"
            || (rule.kind === "per_use" && "component" in rule.per && rule.per.component === unit.rights.root)) {
            return refuse("CONTRIBUTION_TERMS_UNSUPPORTED", `unsupported payment terms for ${contribution.ref} in unit ${unit.unitRef}`, ["unit", unit.unitRef, "contribution", contribution.ref]);
          }
        }
        reached.push(contribution.license);
        let entry = evidence.get(contribution.ref);
        if (!entry) {
          entry = { via: new Set(), invocations: new Set() };
          evidence.set(contribution.ref, entry);
        }
        for (const incoming of contribution.incoming) entry.via.add(incoming.from);
        for (const id of contribution.invocations) entry.invocations.add(id);
      }
    }

    // Normalize full bodies, including authority, so ordering never creates a false conflict.
    const normalized = normalizeAgreement({ ...base, licenses: reached }).licenses;
    const licenses = new Map<string, { license: License; body: string }>();
    const subjects = new Map<string, string>();
    const revokedPins = new Set(revoked.map(licenseKey));
    for (const license of normalized) {
      const key = licenseKey(license);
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
      licenses.set(key, { license, body });
      subjects.set(license.subject, key);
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
        trail.push({ clauseId, ref: license.subject, via: [...entry.via].sort(compare), invocations: [...entry.invocations].sort(compare) });
      }
    }
    const agreement = normalizeAgreement({
      ...base,
      units: base.units.map((unit) => ({ ...unit, components: components.get(unit.unitRef)! })),
      licenses: [...licenses.values()].map(({ license }) => license),
      clauses,
      splits,
      use: { ...base.use, composite, modifies: [...modifies].sort(compare) },
    });
    const compiled = compileEconomics(agreement, options);
    if (!compiled.ok) return compiled;
    const refusals: ContributionPayeesRefusal[] = [];
    for (const unit of units) {
      const quote = BigInt(unit.quote);
      const floor = quote - quote * BigInt(agreement.fee.feeBps) / 10000n;
      const residual = compiled.units.find(({ unitRef }) => unitRef === unit.unitRef)!
        .clauses.find(({ clauseId }) => clauseId === `operator/${unit.unitRef}`)!;
      if (BigInt(residual.amount) < floor) {
        refusals.push({ code: "OPERATOR_BELOW_QUOTE", message: `operator residual for unit ${unit.unitRef} is ${residual.amount}, below quote floor ${floor}`, path: ["unit", unit.unitRef, "operator"] });
      }
    }
    if (refusals.length > 0) return { ok: false, refusals };
    return { ok: true, agreement, compiled, grants, trail: trail.sort((a, b) => compare(a.clauseId, b.clauseId)) };
  } catch {
    return refuse("CONTRIBUTION_INPUT_INVALID", "the contribution payees input could not be compiled as JSON data", ["units"]);
  }
}
