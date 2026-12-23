/** Flatten a composition's pinned rights into inputs for the economics compiler. */
import { z } from "zod";
import {
  ID_PATTERN,
  IdSchema,
  IntendedUseSchema,
  LicenseRefSchema,
  LicenseSchema,
  snapshotJson,
  type Clause,
  type License,
  type Split,
  type Unit,
} from "../economics/index.js";

export const ContributionRightsInputSchema = z.object({
  root: IdSchema,
  contributions: z.array(z.object({
    ref: IdSchema,
    license: LicenseRefSchema,
    dependsOn: z.array(z.object({
      ref: IdSchema,
      license: LicenseRefSchema,
      derivative: z.enum(["compose", "modify"]),
      invocations: z.array(IdSchema).min(1).max(64)
        .refine((ids) => new Set(ids).size === ids.length, "duplicate invocation id"),
    }).strict()).max(32),
  }).strict()).min(1).max(64),
  licenses: z.array(LicenseSchema).max(64),
}).strict();

export type ContributionRightsInput = z.infer<typeof ContributionRightsInputSchema>;
export type ContributionRightsRefusalCode =
  | "CONTRIBUTION_INPUT_INVALID"
  | "CONTRIBUTION_RIGHTS_UNKNOWN"
  | "CONTRIBUTION_LICENSE_CONFLICT"
  | "CONTRIBUTION_CYCLE"
  | "CONTRIBUTION_TOO_DEEP"
  | "CONTRIBUTION_LICENSE_INCOMPATIBLE"
  | "CONTRIBUTION_ID_TOO_LONG"
  | "CONTRIBUTION_REQUIREMENT_UNSUPPORTED";

export interface ContributionRightsRefusal {
  code: ContributionRightsRefusalCode;
  message: string;
  path: string[];
}

export interface ContributionRightsTrail {
  clauseId: string;
  /** Distinct root-to-subject paths, ordered lexicographically by their refs. */
  paths: string[][];
  /** Distinct ids on incoming edges to the subject; the root has no invocations. */
  invocations: string[];
}

export type ContributionRightsResolved = {
  ok: true;
  components: Unit["components"];
  licenses: License[];
  clauses: Clause[];
  splits: Split[];
  parties: string[];
  trail: ContributionRightsTrail[];
} & Pick<z.infer<typeof IntendedUseSchema>, "modifies" | "composite">;

export type ContributionRightsResult = ContributionRightsResolved | {
  ok: false;
  refusals: ContributionRightsRefusal[];
};

type Pin = ContributionRightsInput["contributions"][number]["license"];
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const licenseKey = (pin: Pin): string => `${pin.licenseId}@${pin.version}`;
const readOnce = (value: unknown) => snapshotJson(value, { canonical: true });

function comparePaths(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compare(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function refused(code: ContributionRightsRefusalCode, message: string, path: string[]): ContributionRightsResult {
  return { ok: false, refusals: [{ code, message, path }] };
}

/** Sort set-like license arrays without changing the caller's trusted registry. */
function sortedLicense(license: License): License {
  return {
    ...license,
    grants: {
      ...license.grants,
      fieldsOfUse: [...license.grants.fieldsOfUse].sort(compare),
      regions: [...license.grants.regions].sort(compare),
    },
    requires: {
      ...license.requires,
      payments: license.requires.payments.map((payment) => ({
        ...payment,
        payee: "distribution" in payment.payee
          ? { distribution: [...payment.payee.distribution].sort((a, b) => compare(a.party, b.party)) }
          : payment.payee,
      })).sort((a, b) => compare(a.requirementId, b.requirementId)),
    },
  };
}

/**
 * Read only inert JSON once. All later validation, graph traversal and emitted terms use that copy.
 * This resolves rights and declared requirements only; compileEconomics remains the payment engine.
 */
export function resolveContributionRights(input: unknown): ContributionRightsResult {
  try {
    const copy = readOnce(input);
    if (!copy.ok) return refused("CONTRIBUTION_INPUT_INVALID", copy.reason, []);
    const parsed = ContributionRightsInputSchema.safeParse(copy.value);
    if (!parsed.success) {
      return {
        ok: false,
        refusals: parsed.error.issues.map((issue) => ({
          code: "CONTRIBUTION_INPUT_INVALID" as const,
          message: issue.message,
          path: issue.path.map(String),
        })).sort((a, b) => comparePaths(a.path, b.path) || compare(a.message, b.message)),
      };
    }
    return resolve(parsed.data);
  } catch {
    return refused("CONTRIBUTION_INPUT_INVALID", "the contribution rights could not be resolved", []);
  }
}

function resolve(input: ContributionRightsInput): ContributionRightsResult {
  const contributions = new Map<string, ContributionRightsInput["contributions"][number]>();
  for (const contribution of [...input.contributions].sort((a, b) => compare(a.ref, b.ref))) {
    if (contributions.has(contribution.ref)) {
      return refused("CONTRIBUTION_INPUT_INVALID", "duplicate contribution ref", [contribution.ref]);
    }
    contributions.set(contribution.ref, {
      ...contribution,
      dependsOn: contribution.dependsOn.map((edge) => ({
        ...edge, invocations: [...edge.invocations].sort(compare),
      })).sort((a, b) => compare(a.ref, b.ref)
        || compare(licenseKey(a.license), licenseKey(b.license))
        || compare(a.derivative, b.derivative)
        || comparePaths(a.invocations, b.invocations)),
    });
  }
  const registry = new Map<string, License>();
  for (const license of [...input.licenses].sort((a, b) => compare(licenseKey(a), licenseKey(b)))) {
    const key = licenseKey(license);
    if (registry.has(key)) return refused("CONTRIBUTION_INPUT_INVALID", "duplicate registry license key", [key]);
    registry.set(key, sortedLicense(license));
  }

  const reached = new Map<string, License>();
  const invocations = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();
  const modifies = new Set<string>();
  const onPath = new Set<string>();
  const heights = new Map<string, number>();
  let composite = false;

  // Bind every edge, including edges to already visited nodes. A memoized traversal must never hide
  // a conflicting pin or a second invocation of a dependency shared by two branches.
  const visit = (ref: string, pin: Pin, path: string[]): ContributionRightsResult | undefined => {
    const contribution = contributions.get(ref);
    if (contribution === undefined) {
      return refused("CONTRIBUTION_RIGHTS_UNKNOWN", "a reached contribution is not listed", path);
    }
    const previous = reached.get(ref);
    if (licenseKey(contribution.license) !== licenseKey(pin)
      || (previous !== undefined && licenseKey(previous) !== licenseKey(pin))) {
      return refused("CONTRIBUTION_LICENSE_CONFLICT", "a contribution has conflicting license pins", path);
    }
    const license = registry.get(licenseKey(pin));
    if (license === undefined || license.subject !== ref) {
      return refused("CONTRIBUTION_RIGHTS_UNKNOWN", "the pinned license for this subject is not in the registry", path);
    }
    if (onPath.has(ref)) return refused("CONTRIBUTION_CYCLE", "a contribution depends on itself", path);
    if (heights.has(ref)) return undefined;
    reached.set(ref, license);
    onPath.add(ref);
    let height = 1;
    for (const edge of contribution.dependsOn) {
      composite = true;
      if (edge.derivative === "modify") modifies.add(edge.ref);
      const ids = invocations.get(edge.ref) ?? new Set<string>();
      for (const id of edge.invocations) ids.add(id);
      invocations.set(edge.ref, ids);
      const incoming = parents.get(edge.ref) ?? new Set<string>();
      incoming.add(ref);
      parents.set(edge.ref, incoming);
      const failure = visit(edge.ref, edge.license, [...path, edge.ref]);
      if (failure !== undefined) return failure;
      height = Math.max(height, 1 + heights.get(edge.ref)!);
    }
    onPath.delete(ref);
    heights.set(ref, height);
    return undefined;
  };
  const root = contributions.get(input.root);
  if (root === undefined) return refused("CONTRIBUTION_RIGHTS_UNKNOWN", "the root contribution is not listed", [input.root]);
  const failure = visit(input.root, root.license, [input.root]);
  if (failure !== undefined) return failure;
  // Count contribution levels (the root is level one), using the longest path in the DAG.
  if (heights.get(input.root)! > 16) {
    return refused("CONTRIBUTION_TOO_DEEP", "the contribution graph is deeper than 16", [input.root]);
  }

  const refs = [...reached.keys()].sort(compare);
  for (const parent of refs) {
    const parentLicense = reached.get(parent)!;
    for (const edge of contributions.get(parent)!.dependsOn) {
      const license = reached.get(edge.ref)!;
      if (edge.derivative === "compose" && !license.grants.compose) {
        return refused("CONTRIBUTION_LICENSE_INCOMPATIBLE", "the dependency does not grant composition", [parent, edge.ref, "grants.compose"]);
      }
      if (edge.derivative === "modify") {
        if (!license.grants.modify) {
          return refused("CONTRIBUTION_LICENSE_INCOMPATIBLE", "the dependency does not grant modification", [parent, edge.ref, "grants.modify"]);
        }
        if (license.class === "share-alike"
          && (parentLicense.class !== "share-alike" || parentLicense.shareAlikeTag !== license.shareAlikeTag)) {
          return refused("CONTRIBUTION_LICENSE_INCOMPATIBLE", "a modified share-alike dependency requires the parent's license to share its tag", [parent, edge.ref, "shareAlikeTag"]);
        }
      }
    }
  }

  const pathCache = new Map<string, string[][]>([[input.root, [[input.root]]]]);
  const pathsTo = (ref: string): string[][] => {
    const cached = pathCache.get(ref);
    if (cached !== undefined) return cached;
    const paths = [...parents.get(ref)!].sort(compare)
      .flatMap((parent) => pathsTo(parent).map((path) => [...path, ref]))
      .sort(comparePaths);
    pathCache.set(ref, paths);
    return paths;
  };
  const clauses: Clause[] = [];
  const splits: Split[] = [];
  const trail: ContributionRightsTrail[] = [];
  const parties = new Set<string>();
  const clauseIds = new Set<string>();
  for (const ref of refs) {
    const license = reached.get(ref)!;
    parties.add(license.licensor);
    for (const requirement of license.requires.payments) {
      const clauseId = `${licenseKey(license)}/${requirement.requirementId}`;
      if (!ID_PATTERN.test(clauseId)) {
        return refused("CONTRIBUTION_ID_TOO_LONG", "the generated clause id is not a valid id", [ref, requirement.requirementId]);
      }
      if (clauseIds.has(clauseId)) {
        return refused("CONTRIBUTION_INPUT_INVALID", "requirements generate duplicate clause ids", [clauseId]);
      }
      clauseIds.add(clauseId);
      if (requirement.rule.kind === "percent_by_schedule") {
        return refused("CONTRIBUTION_REQUIREMENT_UNSUPPORTED", "a schedule requirement needs a separately pinned rate", [ref, requirement.requirementId]);
      }
      let to: Clause["to"] = { party: license.licensor };
      if ("distribution" in requirement.payee) {
        const splitId = `${clauseId}/split`;
        if (!ID_PATTERN.test(splitId)) {
          return refused("CONTRIBUTION_ID_TOO_LONG", "the generated split id is not a valid id", [ref, requirement.requirementId]);
        }
        to = { split: splitId };
        splits.push({
          splitId,
          label: splitId,
          members: requirement.payee.distribution.map((member) => {
            parties.add(member.party);
            return { to: { party: member.party }, weight: member.weight, role: member.role, subject: member.subject };
          }),
        });
      }
      clauses.push({
        clauseId,
        label: clauseId,
        role: requirement.role,
        subject: ref,
        underLicense: { licenseId: license.licenseId, version: license.version },
        rule: requirement.rule,
        appliesTo: requirement.per === "agreement" ? { oncePerAgreementUsing: ref } : { usingComponent: ref },
        to,
      });
      trail.push({ clauseId, paths: pathsTo(ref), invocations: [...(invocations.get(ref) ?? [])].sort(compare) });
    }
  }
  return {
    ok: true,
    components: refs.map((ref) => ({ ref, uses: ref === input.root ? "1" : String(invocations.get(ref)!.size) })),
    licenses: [...reached.values()].sort((a, b) => compare(licenseKey(a), licenseKey(b))),
    clauses: clauses.sort((a, b) => compare(a.clauseId, b.clauseId)),
    splits: splits.sort((a, b) => compare(a.splitId, b.splitId)),
    parties: [...parties].sort(compare),
    modifies: [...modifies].sort(compare),
    composite,
    trail: trail.sort((a, b) => compare(a.clauseId, b.clauseId)),
  };
}
