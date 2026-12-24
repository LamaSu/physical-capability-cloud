/** Pure requests for one missing fact, versioned answers, and unchanged qualification. */
import { sha256 } from "@noble/hashes/sha256";
import { z } from "zod";
import { canonicalize } from "../util/canonical.js";
import { KNOWN_UNITS, PredicateSchema, QuantitySchema, type Predicate } from "./composition.js";
import {
  evaluateEligibility, evaluatePredicate,
  type EligibilityResult,
} from "./predicate-eligibility.js";

const IdSchema = z.string().min(1);
const TimestampSchema = z.string().datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)), "invalid timestamp");
const EvidenceSchema = z.array(z.string());
const OptionsSchema = z.object({
  repeatAllowed: z.boolean(), requiredEvidence: EvidenceSchema.optional(),
}).strict();
const FactEntrySchema = z.object({
  quantity: QuantitySchema.optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  evidence: EvidenceSchema.optional(),
}).strict();
const FactsSchema = z.record(FactEntrySchema);
const requestFields = {
  requestId: IdSchema,
  requestRevision: z.number().int().safe().min(1),
  unit: z.enum(KNOWN_UNITS),
  acceptedSources: z.array(IdSchema).nonempty(),
  requiredEvidence: EvidenceSchema.optional(),
  allowedRecipients: z.array(IdSchema).nonempty()
    .refine((ids) => new Set(ids).size === ids.length, "duplicate recipients"),
  maxAgeSeconds: z.number().int().safe().positive(),
  deadline: TimestampSchema,
};
const VisibilitySchema = z.enum(["private", "restricted", "public"]);

export const FactRequestSchema = z.object({
  ...requestFields,
  predicatesDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  factKey: z.string().regex(/^(?:asset|fact|node-output):[\s\S]+$/),
  createdAt: TimestampSchema,
  visibility: VisibilitySchema,
  // Present only on a permitted repeat request, and then always together.
  remedy: z.literal("repeat-measurement").optional(),
  priorObservation: FactEntrySchema.optional(),
}).strict().refine((request) => Date.parse(request.deadline) > Date.parse(request.createdAt),
  "deadline must follow creation")
  .refine((request) => (request.remedy === undefined) === (request.priorObservation === undefined),
    "remedy and priorObservation must be given together");
export type FactRequest = z.infer<typeof FactRequestSchema>;

export const CreateFactRequestSchema = z.object({
  ...requestFields,
  predicates: z.array(PredicateSchema),
  facts: FactsSchema,
  options: OptionsSchema,
  predicateIndex: z.number().int().safe(),
  visibility: VisibilitySchema.default("private"),
  /** Separate from options.repeatAllowed: permits asking for a repeat of a bound-straddling measurement. */
  repeatPermitted: z.boolean().default(false),
  now: TimestampSchema,
}).strict();
export type CreateFactRequestInput = z.input<typeof CreateFactRequestSchema>;

const answerFields = {
  version: z.number().int().safe(),
  responder: IdSchema,
  quantity: QuantitySchema.optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  source: IdSchema,
  observedAt: TimestampSchema,
  validUntil: TimestampSchema.optional(),
  evidence: EvidenceSchema,
};
const hasOnePayload = (answer: { quantity?: unknown; value?: unknown }): boolean =>
  (answer.quantity !== undefined) !== (answer.value !== undefined);

export const FactAnswerSchema = z.object(answerFields).strict()
  .refine(hasOnePayload, "provide exactly one of quantity or value");
export type FactAnswer = z.infer<typeof FactAnswerSchema>;
export const RecordedFactAnswerSchema = z.object({ ...answerFields, qualifying: z.boolean() }).strict()
  .refine(hasOnePayload, "provide exactly one of quantity or value");
export type RecordedFactAnswer = z.infer<typeof RecordedFactAnswerSchema>;

const AttachAnswerSchema = z.object({
  factRequest: FactRequestSchema,
  priorAnswers: z.array(RecordedFactAnswerSchema),
  answer: FactAnswerSchema,
  now: TimestampSchema,
}).strict();
export const RerunQualificationSchema = z.object({
  factRequest: FactRequestSchema,
  requestId: IdSchema,
  requestRevision: z.number().int().safe().min(1),
  predicates: z.array(PredicateSchema),
  facts: FactsSchema,
  options: OptionsSchema,
  answers: z.array(RecordedFactAnswerSchema),
  now: TimestampSchema,
}).strict();
export type RerunQualificationInput = z.infer<typeof RerunQualificationSchema>;
// Compare the committed identity even when a changed revision/predicate is malformed.
const RerunIdentitySchema = z.object({ factRequest: FactRequestSchema }).passthrough();

export type CreateFactRequestResult = { ok: true; factRequest: FactRequest } | {
  ok: false;
  reason: "invalid-request" | "predicate-index-out-of-range" | "predicate-not-missing" | "deadline-passed";
};
export type AttachAnswerResult = { ok: true; answers: RecordedFactAnswer[] } | {
  ok: false;
  reason: "recipient-not-allowed" | "deadline-passed" | "unit-mismatch" | "version-conflict" | "stale" | "invalid-answer";
};
export type RerunQualificationResult = ({ ok: true; answerValid: boolean } & EligibilityResult)
  | { ok: false; reason: "request-changed" | "invalid-request" };

/** Validate owned plain data, without invoking caller getters/toJSON or retaining aliases. */
function parseData<S extends z.ZodTypeAny>(schema: S, input: unknown): z.infer<S> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(canonicalize(input)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function predicatesDigest(predicates: unknown): string {
  const hash = sha256(canonicalize(predicates));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Keep the evaluator's reference order, including references used as bounds. */
function predicateRefs(predicate: Predicate): Extract<Predicate, { kind: "exists" }>["subject"][] {
  if (predicate.kind === "exists") return [predicate.subject];
  const expressions = predicate.kind === "equals" || predicate.kind === "comparison"
    ? [predicate.left, predicate.right]
    : predicate.kind === "within-range" ? [predicate.value, predicate.minimum, predicate.maximum] : [];
  return expressions.flatMap((expression) => expression.kind === "ref" ? [expression.ref] : []);
}

export function createFactRequest(input: unknown): CreateFactRequestResult {
  const parsed = parseData(CreateFactRequestSchema, input);
  if (!parsed) return { ok: false, reason: "invalid-request" };
  const { predicates, facts, options, predicateIndex, repeatPermitted, now } = parsed;
  if (predicateIndex < 0 || predicateIndex >= predicates.length) {
    return { ok: false, reason: "predicate-index-out-of-range" };
  }
  if (Date.parse(parsed.deadline) <= Date.parse(now)) return { ok: false, reason: "deadline-passed" };
  const predicate = predicates[predicateIndex];
  const isMissing = (result: ReturnType<typeof evaluatePredicate>): boolean =>
    result.status === "unresolved" && (result.reason === "fact-missing" || result.reason === "evidence-missing");
  const evaluation = evaluatePredicate(predicate, facts, options);
  const factKeyOf = (subject: ReturnType<typeof predicateRefs>[number]): string => `${subject.kind}:${subject.id}`;
  let ref: ReturnType<typeof predicateRefs>[number] | undefined;
  let repeat: { remedy: "repeat-measurement"; priorObservation: z.infer<typeof FactEntrySchema> } | undefined;
  if (repeatPermitted && evaluation.status === "unresolved" && evaluation.remedy === "repeat-measurement") {
    // The overlapping measurement is the first referenced fact that exists and holds a quantity.
    ref = predicateRefs(predicate).find((subject) => Object.hasOwn(facts, factKeyOf(subject))
      && facts[factKeyOf(subject)].quantity !== undefined);
    if (!ref) return { ok: false, reason: "predicate-not-missing" };
    repeat = { remedy: "repeat-measurement", priorObservation: facts[factKeyOf(ref)] }; // owned parse copy
  } else {
    if (!isMissing(evaluation)) return { ok: false, reason: "predicate-not-missing" };
    ref = predicateRefs(predicate).find((subject) =>
      isMissing(evaluatePredicate({ kind: "exists", subject }, facts, options)));
    if (!ref) return { ok: false, reason: "predicate-not-missing" };
  }
  const requiredEvidence = parsed.requiredEvidence ?? options.requiredEvidence;
  return {
    ok: true,
    factRequest: {
      requestId: parsed.requestId,
      requestRevision: parsed.requestRevision,
      predicatesDigest: predicatesDigest(predicates),
      factKey: factKeyOf(ref),
      unit: parsed.unit,
      acceptedSources: parsed.acceptedSources,
      ...(requiredEvidence === undefined ? {} : { requiredEvidence }),
      allowedRecipients: parsed.allowedRecipients,
      maxAgeSeconds: parsed.maxAgeSeconds,
      deadline: parsed.deadline,
      createdAt: now,
      visibility: parsed.visibility,
      ...(repeat ?? {}),
    },
  };
}

function qualifies(request: FactRequest, answer: FactAnswer): boolean {
  return request.acceptedSources.includes(answer.source)
    && (request.requiredEvidence ?? []).every((kind) => answer.evidence.includes(kind));
}

function fresh(request: FactRequest, answer: FactAnswer, now: string): boolean {
  const age = Date.parse(now) - Date.parse(answer.observedAt);
  return age >= 0 && age / 1000 <= request.maxAgeSeconds;
}

/** Histories are append-only, contiguous versions for this request's recipients/unit/policy. */
function validHistory(request: FactRequest, answers: RecordedFactAnswer[]): boolean {
  return answers.every((answer, index) => answer.version === index + 1
    && request.allowedRecipients.includes(answer.responder)
    && (answer.quantity === undefined || answer.quantity.unit === request.unit)
    && answer.qualifying === qualifies(request, answer));
}

export function attachAnswer(
  factRequest: unknown, priorAnswers: unknown, answer: unknown, now: unknown,
): AttachAnswerResult {
  const parsed = parseData(AttachAnswerSchema, { factRequest, priorAnswers, answer, now });
  if (!parsed) return { ok: false, reason: "invalid-answer" };
  const request = parsed.factRequest;
  const candidate = parsed.answer;
  if (!request.allowedRecipients.includes(candidate.responder)) return { ok: false, reason: "recipient-not-allowed" };
  if (Date.parse(parsed.now) > Date.parse(request.deadline)) return { ok: false, reason: "deadline-passed" };
  if (candidate.quantity !== undefined && candidate.quantity.unit !== request.unit) {
    return { ok: false, reason: "unit-mismatch" };
  }
  if (!validHistory(request, parsed.priorAnswers)) return { ok: false, reason: "invalid-answer" };
  if (candidate.version !== parsed.priorAnswers.length + 1) return { ok: false, reason: "version-conflict" };
  if (!fresh(request, candidate, parsed.now)) return { ok: false, reason: "stale" };
  return {
    ok: true,
    answers: [...parsed.priorAnswers, { ...candidate, qualifying: qualifies(request, candidate) }],
  };
}

/** Use the highest eligible version, leaving answer validity separate from predicate truth. */
export function rerunQualification(input: unknown): RerunQualificationResult {
  const snapshot = parseData(RerunIdentitySchema, input);
  if (!snapshot) return { ok: false, reason: "invalid-request" };
  if (snapshot.requestId !== snapshot.factRequest.requestId
    || snapshot.requestRevision !== snapshot.factRequest.requestRevision) {
    return { ok: false, reason: "request-changed" };
  }
  try {
    if (predicatesDigest(snapshot.predicates) !== snapshot.factRequest.predicatesDigest) {
      return { ok: false, reason: "request-changed" };
    }
  } catch {
    return { ok: false, reason: "request-changed" };
  }
  const parsed = RerunQualificationSchema.safeParse(snapshot);
  if (!parsed.success) return { ok: false, reason: "invalid-request" };
  const { factRequest, predicates, facts, options, answers, now } = parsed.data;
  if (!validHistory(factRequest, answers)) return { ok: false, reason: "invalid-request" };
  const latest = [...answers].reverse().find((answer) => answer.qualifying && fresh(factRequest, answer, now)
    && (answer.validUntil === undefined || Date.parse(now) <= Date.parse(answer.validUntil)));
  const mergedFacts = { ...facts };
  if (latest) {
    mergedFacts[factRequest.factKey] = {
      ...(latest.quantity === undefined ? { value: latest.value } : { quantity: latest.quantity }),
      evidence: latest.evidence,
    };
  }
  return { ok: true, ...evaluateEligibility(predicates, mergedFacts, options), answerValid: latest !== undefined };
}
