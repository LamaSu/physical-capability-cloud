import { z } from "zod";
import { IdSchema, LicenseRefSchema, LicenseSchema, snapshotJson, type License } from "../economics/index.js";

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
  | "CONTRIBUTION_LICENSE_INCOMPATIBLE";

export interface ContributionRightsRefusal {
  code: ContributionRightsRefusalCode;
  message: string;
  path: string[];
}

export interface ContributionIncoming {
  from: string;
  derivative: "compose" | "modify";
  invocations: string[];
}

export interface ResolvedContributionRights {
  ref: string;
  license: License;
  incoming: ContributionIncoming[];
  invocations: string[];
}

export type ContributionRightsResult = {
  ok: true;
  contributions: ResolvedContributionRights[];
  /** Distinct dependency refs reached through modify edges. */
  modifies: string[];
  /** Whether any reached edge composes a dependency. */
  composite: boolean;
} | { ok: false; refusals: ContributionRightsRefusal[] };

type Refused = Extract<ContributionRightsResult, { ok: false }>;
type LicenseRef = z.infer<typeof LicenseRefSchema>;

function refuse(code: ContributionRightsRefusalCode, message: string, path: string[]): Refused {
  return { ok: false, refusals: [{ code, message, path }] };
}

const licenseKey = (pin: LicenseRef): string => `${pin.licenseId}\0${pin.version}`;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/**
 * Resolve rights and invocation evidence for the root's declared dependency DAG.
 * An ok:true result means every reached license is bound by id and version,
 * has a matching subject, allows commercial use, grants each edge's derivative,
 * and satisfies share-alike requirements on modify edges.
 * It does not check validity dates, authority, field of use, region, or resell.
 * Callers must still run compileEconomics for those checks and must not treat
 * ok as full rights clearance.
 * Each edge is checked once, including edges to finished nodes. Memoized subtree
 * heights bound the longest chain without enumerating paths through shared nodes.
 */
export function resolveContributionRights(value: unknown): ContributionRightsResult {
  try {
    const snapshot = snapshotJson(value, { canonical: true });
    if (!snapshot.ok) return refuse("CONTRIBUTION_INPUT_INVALID", snapshot.reason, []);
    const parsed = ContributionRightsInputSchema.safeParse(snapshot.value);
    if (!parsed.success) {
      return {
        ok: false,
        refusals: parsed.error.issues.map((issue) => ({
          code: "CONTRIBUTION_INPUT_INVALID",
          message: issue.message,
          path: issue.path.map(String),
        })),
      };
    }
    const input = parsed.data;
    const nodes = new Map<string, { node: ContributionRightsInput["contributions"][number]; index: number }>();
    for (const [index, node] of input.contributions.entries()) {
      if (nodes.has(node.ref)) {
        return refuse("CONTRIBUTION_INPUT_INVALID", `duplicate contribution ref: ${node.ref}`, ["contributions", String(index), "ref"]);
      }
      const dependencyRefs = new Set<string>();
      for (const [edgeIndex, edge] of node.dependsOn.entries()) {
        if (dependencyRefs.has(edge.ref)) {
          return refuse(
            "CONTRIBUTION_INPUT_INVALID",
            `duplicate dependency ref: ${edge.ref}`,
            ["contributions", String(index), "dependsOn", String(edgeIndex), "ref"],
          );
        }
        dependencyRefs.add(edge.ref);
      }
      nodes.set(node.ref, { node, index });
    }
    const licenses = new Map<string, License>();
    for (const [index, license] of input.licenses.entries()) {
      const key = licenseKey(license);
      if (licenses.has(key)) {
        return refuse("CONTRIBUTION_INPUT_INVALID", `duplicate registry pin for ${license.subject}: ${license.licenseId}@${license.version}`, ["licenses", String(index)]);
      }
      // Keep the registry entry intact, including every array's declared order.
      licenses.set(key, license);
    }

    const reached = new Map<string, ResolvedContributionRights>();
    const resolvePin = (ref: string, pin: LicenseRef, path: string[]): { ok: true; contribution: ResolvedContributionRights } | Refused => {
      const entry = nodes.get(ref);
      if (!entry) return refuse("CONTRIBUTION_RIGHTS_UNKNOWN", `unlisted contribution: ${ref}`, path);
      if (licenseKey(entry.node.license) !== licenseKey(pin)) {
        return refuse("CONTRIBUTION_LICENSE_CONFLICT", `conflicting license pin for ${ref}`, [...path, "license"]);
      }
      const license = licenses.get(licenseKey(pin));
      if (!license) return refuse("CONTRIBUTION_RIGHTS_UNKNOWN", `missing registry license for ${ref}`, [...path, "license"]);
      if (license.subject !== ref) {
        return refuse("CONTRIBUTION_RIGHTS_UNKNOWN", `license subject does not match ${ref}`, [...path, "license"]);
      }
      if (license.class === "noncommercial" || license.grants.commercialUse === false) {
        return refuse("CONTRIBUTION_LICENSE_INCOMPATIBLE", `commercial use is not allowed for ${ref}`, [...path, "license"]);
      }
      let contribution = reached.get(ref);
      if (!contribution) {
        contribution = { ref, license, incoming: [], invocations: [] };
        reached.set(ref, contribution);
      }
      return { ok: true, contribution };
    };

    const root = nodes.get(input.root);
    if (!root) return refuse("CONTRIBUTION_RIGHTS_UNKNOWN", `unlisted root: ${input.root}`, ["root"]);
    const rootRights = resolvePin(input.root, root.node.license, ["contributions", String(root.index)]);
    if (!rootRights.ok) return rootRights;

    const visiting = new Set<string>();
    const heights = new Map<string, number>();
    const modifies = new Set<string>();
    let composite = false;
    const visit = (ref: string): { ok: true; height: number } | Refused => {
      const cached = heights.get(ref);
      if (cached !== undefined) return { ok: true, height: cached };
      visiting.add(ref);
      const { node, index } = nodes.get(ref)!;
      const parent = reached.get(ref)!;
      let height = 1;
      for (const [edgeIndex, edge] of node.dependsOn.entries()) {
        const path = ["contributions", String(index), "dependsOn", String(edgeIndex)];
        // Binding and compatibility are edge checks, never skipped by memoization.
        const child = resolvePin(edge.ref, edge.license, path);
        if (!child.ok) return child;
        const license = child.contribution.license;
        if (!license.grants[edge.derivative]) {
          return refuse("CONTRIBUTION_LICENSE_INCOMPATIBLE", `${edge.derivative} is not granted for ${edge.ref}`, path);
        }
        if (edge.derivative === "modify") {
          if (license.class === "share-alike"
            && (parent.license.class !== "share-alike" || parent.license.shareAlikeTag !== license.shareAlikeTag)) {
            return refuse("CONTRIBUTION_LICENSE_INCOMPATIBLE", `modifying ${edge.ref} requires the same share-alike tag on ${ref}`, path);
          }
          modifies.add(edge.ref);
        } else {
          composite = true;
        }
        child.contribution.incoming.push({
          from: ref,
          derivative: edge.derivative,
          invocations: [...edge.invocations].sort(compare),
        });
        if (visiting.has(edge.ref)) {
          return refuse("CONTRIBUTION_CYCLE", `dependency cycle reaches ${edge.ref}`, path);
        }
        const subtree = visit(edge.ref);
        if (!subtree.ok) return subtree;
        height = Math.max(height, 1 + subtree.height);
        if (height > 16) {
          return refuse("CONTRIBUTION_TOO_DEEP", "dependency chain exceeds 16 levels", path);
        }
      }
      visiting.delete(ref);
      heights.set(ref, height);
      return { ok: true, height };
    };
    const traversal = visit(input.root);
    if (!traversal.ok) return traversal;

    const contributions = [...reached.values()].sort((a, b) => compare(a.ref, b.ref));
    for (const contribution of contributions) {
      contribution.incoming.sort((a, b) => compare(a.from, b.from)
        || compare(a.derivative, b.derivative)
        || compare(a.invocations.join("\0"), b.invocations.join("\0")));
      const ids = new Set<string>();
      for (const incoming of contribution.incoming) {
        for (const id of incoming.invocations) ids.add(id);
      }
      contribution.invocations = [...ids].sort(compare);
    }
    return { ok: true, contributions, modifies: [...modifies].sort(compare), composite };
  } catch {
    return refuse("CONTRIBUTION_INPUT_INVALID", "the contribution input could not be resolved as JSON data", []);
  }
}
