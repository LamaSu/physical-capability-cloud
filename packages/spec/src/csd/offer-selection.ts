/** Pure, conjunctive offer selection with no commercial preference. */
// Pre-1.0 preview entry point: result shape may change in a minor release; only selectEligibleOffers is exported.
import { z } from "zod";
import { PredicateSchema } from "./composition.js";
import { evaluateEligibility, type PredicateEligibilityResult } from "./predicate-eligibility.js";

const RequestSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().min(1),
  predicates: z.array(PredicateSchema).min(1),
  repeatAllowed: z.boolean(),
  requiredEvidence: z.array(z.string()).optional(),
}).strict();
const OfferSchema = z.object({
  offerId: z.string().min(1),
  facts: z.record(z.unknown()),
}).strict();
const OffersSchema = z.array(OfferSchema);

type Request = z.infer<typeof RequestSchema>;
type InvalidReason = "invalid-request" | "invalid-offers" | "duplicate-offer-id";
interface EligibleOffer {
  offerId: string;
  results: PredicateEligibilityResult[];
}
interface Gap {
  predicateIndex: number;
  factKeys: string[];
  reason: PredicateEligibilityResult["reason"];
  missingEvidence?: string[];
  remedy?: PredicateEligibilityResult["remedy"];
}
interface UnresolvedOffer {
  offerId: string;
  gaps: Gap[];
}
type SelectionResult = { ok: false; reason: InvalidReason } | {
  ok: true;
  request: Request;
  asOf: string;
  eligible: EligibleOffer[];
  unresolved: UnresolvedOffer[];
  excludedCount: number;
};

/** Same plain-data copy discipline as the evaluator; never invoke accessors/toJSON. */
function copyData(input: unknown, ancestors = new Set<object>()): unknown {
  if (input === null || typeof input !== "object") {
    if (typeof input === "function" || typeof input === "symbol") throw new TypeError("not data");
    return input;
  }
  const prototype = Object.getPrototypeOf(input);
  if (ancestors.has(input) || Object.getOwnPropertySymbols(input).length > 0
    || (Array.isArray(input) ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)) {
    throw new TypeError("not plain acyclic data");
  }
  const next = new Set(ancestors).add(input);
  const copy = Array.isArray(input) ? new Array(input.length) : Object.create(prototype);
  for (const key of Object.getOwnPropertyNames(input)) {
    if (Array.isArray(input) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
    if (!Object.hasOwn(descriptor, "value")) throw new TypeError("accessor");
    Object.defineProperty(copy, key, {
      value: copyData(descriptor.value, next), enumerable: descriptor.enumerable, writable: true, configurable: true,
    });
  }
  return copy;
}

const byOfferId = (a: { offerId: string }, b: { offerId: string }): number =>
  a.offerId < b.offerId ? -1 : a.offerId > b.offerId ? 1 : 0;

function hasOnlyKeys(input: object, keys: readonly string[]): boolean {
  return Object.getOwnPropertyNames(input).every((key) => keys.includes(key));
}

/** Apply every requested predicate to every offer, returning only permitted disclosures. */
export function selectEligibleOffers(input: unknown): SelectionResult {
  let invalidReason: InvalidReason = "invalid-request";
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, reason: invalidReason };
    }
    const prototype = Object.getPrototypeOf(input);
    if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(input).length > 0) {
      return { ok: false, reason: invalidReason };
    }
    // Inspect the envelope without reading user properties. Copy each section before parsing it
    // so malformed offers can be distinguished from a malformed request.
    const fields = Object.getOwnPropertyDescriptors(input);
    if (Object.keys(fields).some((key) => key !== "request" && key !== "offers" && key !== "asOf")) {
      return { ok: false, reason: invalidReason };
    }
    const value = (key: string): unknown => {
      const descriptor = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (descriptor && !Object.hasOwn(descriptor, "value")) throw new TypeError("accessor");
      return descriptor?.value;
    };
    const ancestors = new Set([input]);
    const requestCopy = copyData(value("request"), ancestors);
    const parsedRequest = RequestSchema.safeParse(requestCopy);
    const asOf = value("asOf");
    if (!parsedRequest.success || typeof asOf !== "string" || asOf.length === 0) {
      return { ok: false, reason: invalidReason };
    }
    // Keep the original plain-data shape (including optional own undefined fields).
    const request = requestCopy as Request;
    if (!hasOnlyKeys(request, Object.keys(RequestSchema.shape))) return { ok: false, reason: invalidReason };

    invalidReason = "invalid-offers";
    const offersCopy = copyData(value("offers"), ancestors);
    const parsedOffers = OffersSchema.safeParse(offersCopy);
    if (!parsedOffers.success) return { ok: false, reason: invalidReason };
    const offers = offersCopy as z.infer<typeof OffersSchema>;
    if (offers.some((offer) => !hasOnlyKeys(offer, Object.keys(OfferSchema.shape)))) {
      return { ok: false, reason: invalidReason };
    }
    const offerIds = new Set<string>();
    for (const offer of offers) {
      if (offerIds.has(offer.offerId)) return { ok: false, reason: "duplicate-offer-id" };
      offerIds.add(offer.offerId);
    }

    const eligible: EligibleOffer[] = [];
    const unresolved: UnresolvedOffer[] = [];
    let excludedCount = 0;
    const options = { repeatAllowed: request.repeatAllowed, requiredEvidence: request.requiredEvidence };
    for (const offer of offers) {
      const evaluation = evaluateEligibility(request.predicates, offer.facts, options);
      if (evaluation.status === "satisfied") {
        eligible.push({ offerId: offer.offerId, results: evaluation.results });
      } else if (evaluation.status === "unresolved") {
        const gaps: Gap[] = [];
        evaluation.results.forEach((result, predicateIndex) => {
          if (result.status !== "satisfied") gaps.push({
            predicateIndex, factKeys: [...result.factKeys], reason: result.reason,
            ...(result.missingEvidence === undefined ? {} : { missingEvidence: result.missingEvidence }),
            ...(result.remedy === undefined ? {} : { remedy: result.remedy }),
          });
        });
        unresolved.push({ offerId: offer.offerId, gaps });
      } else {
        excludedCount++;
      }
    }
    return {
      ok: true, request, asOf,
      eligible: eligible.sort(byOfferId), unresolved: unresolved.sort(byOfferId), excludedCount,
    };
  } catch {
    return { ok: false, reason: invalidReason };
  }
}
