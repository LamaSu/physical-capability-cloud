import type { PaymentRequirement } from "../economics/index.js";
import { resolveContributionRights, type ContributionRightsRefusal } from "./contribution-rights.js";

export interface ContributionEntitlement {
  ref: string;
  licenseId: string;
  version: number;
  requirementId: string;
  role: PaymentRequirement["role"];
  payee: { party: string } | {
    distribution: Array<{
      party: string;
      weight: number;
      role: PaymentRequirement["role"] | null;
      subject: string | null;
    }>;
  };
  trigger: { per: "agreement" } | { per: "using-unit"; invocation: string };
  via: string[];
}

const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** Derive each reached dependency's declared payment clauses at their evidenced scope. */
export function deriveContributionEntitlements(value: unknown):
  | { ok: true; entitlements: ContributionEntitlement[] }
  | { ok: false; refusals: ContributionRightsRefusal[] } {
  const resolved = resolveContributionRights(value);
  if (!resolved.ok) return resolved;

  const entitlements: ContributionEntitlement[] = [];
  for (const { ref, license, incoming } of resolved.contributions) {
    // Only the root has no incoming edges in a successfully resolved dependency DAG.
    if (incoming.length === 0 || license.requires.payments.length === 0) continue;

    const parents = new Set<string>();
    const invocationParents = new Map<string, Set<string>>();
    for (const edge of incoming) {
      parents.add(edge.from);
      for (const invocation of edge.invocations) {
        let via = invocationParents.get(invocation);
        if (!via) {
          via = new Set<string>();
          invocationParents.set(invocation, via);
        }
        via.add(edge.from);
      }
    }

    for (const requirement of license.requires.payments) {
      const base = {
        ref,
        licenseId: license.licenseId,
        version: license.version,
        requirementId: requirement.requirementId,
        role: requirement.role,
        payee: "licensor" in requirement.payee
          ? { party: license.licensor }
          : { distribution: requirement.payee.distribution.map((member) => ({ ...member })) },
      };
      if (requirement.per === "agreement") {
        entitlements.push({ ...base, trigger: { per: "agreement" }, via: [...parents].sort(compare) });
      } else {
        for (const [invocation, via] of invocationParents) {
          entitlements.push({
            ...base,
            trigger: { per: "using-unit", invocation },
            via: [...via].sort(compare),
          });
        }
      }
    }
  }

  entitlements.sort((a, b) => compare(a.ref, b.ref)
    || compare(a.licenseId, b.licenseId)
    || (a.version < b.version ? -1 : a.version > b.version ? 1 : 0)
    || compare(a.requirementId, b.requirementId)
    || compare(
      a.trigger.per === "agreement" ? "" : a.trigger.invocation,
      b.trigger.per === "agreement" ? "" : b.trigger.invocation,
    ));
  return { ok: true, entitlements };
}
