import { z } from "zod";
import type { FundingStatus } from "./opportunity.js";

export const CHALLENGE_DESCRIPTOR_SCHEMA = "pcc.challenge-descriptor.v0" as const;
export const CHALLENGE_TRACKS = ["analytical-instrument", "manufacturing", "logistics-software"] as const;
export const CHALLENGE_VARIANTS = ["clean-room", "adk"] as const;
export const CHALLENGE_FUNDING_STATUSES = ["unfunded", "funded"] as const satisfies readonly FundingStatus[];
export const CHALLENGE_TITLE_PROBLEMS = ["reward", "payout", "guarantee", "certification"] as const;

export type ChallengeTrack = (typeof CHALLENGE_TRACKS)[number];
export type ChallengeVariant = (typeof CHALLENGE_VARIANTS)[number];
export type ChallengeTitleProblem = (typeof CHALLENGE_TITLE_PROBLEMS)[number];

export interface ChallengePinnedRef {
  id: string;
  version: string;
  digest: string;
}

export type ChallengeFunding = { status: "unfunded" } | { status: "funded"; opportunityId: string };

export interface ChallengeEnvironment {
  device: "synthetic";
  network: "none";
}

export interface ChallengeSubmission {
  form: "source-archive";
}

export interface ChallengeAcceptance {
  rule: "all-pass";
  clauses: string[];
  negativeControls: string[];
}

export interface ChallengeEvaluation {
  method: "pinned-runner-result";
  reviewer: "independent";
}

export interface ChallengeDisclosure {
  materials: "public-only";
  results: "unpublished";
}

/**
 * The pinned inputs and rules of one synthetic conformance challenge.
 * Passing is a test result only; it grants no award, payment, eligibility or certification.
 * There is no verifier field: a funded deal's verifier is fixed by its escrow implementation.
 */
export interface ChallengeDescriptor {
  schema: typeof CHALLENGE_DESCRIPTOR_SCHEMA;
  id: string;
  version: string;
  title: string;
  track: ChallengeTrack;
  variant: ChallengeVariant;
  specs: ChallengePinnedRef[];
  fixtures: ChallengePinnedRef[];
  runner: ChallengePinnedRef;
  /** Admits only its v0 value; widening it needs a new schema version. */
  environment: ChallengeEnvironment;
  /** Admits only its v0 value; widening it needs a new schema version. */
  submission: ChallengeSubmission;
  acceptance: ChallengeAcceptance;
  /**
   * "funded" restates the named opportunity's own status, read from that opportunity's producer.
   * The descriptor never carries an amount, currency or reward. A missing funding reads "unfunded".
   */
  funding: ChallengeFunding;
  deadline?: { closesAt: string };
  /** Admits only its v0 value; widening it needs a new schema version. */
  evaluation: ChallengeEvaluation;
  /** Admits only its v0 value; widening it needs a new schema version. */
  disclosure: ChallengeDisclosure;
}

const TitleProblemPatterns: readonly [ChallengeTitleProblem, RegExp][] = [
  ["reward", /\b(?:reward|rewards|prize|prizes|award|awards|bounty|bounties)\b/i],
  ["payout", /\b(?:payout|payouts|pay out|paid|earn|earns|earned|earning|earnings|compensation|compensated)\b/i],
  ["guarantee", /\b(?:guarantee|guarantees|guaranteed)\b/i],
  ["certification", /\b(?:certif|eligib)\w*\b/i],
];

export function challengeTitleProblem(title: string): ChallengeTitleProblem | null {
  return TitleProblemPatterns.find(([, pattern]) => pattern.test(title))?.[0] ?? null;
}

const TitleSchema = z.string().min(1).max(120).superRefine((title, ctx) => {
  if (title !== title.trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "title must equal its trim" });
  }
  if (/[\u0000-\u001f\u007f]/.test(title)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "title contains a control character" });
  }
  const problem = challengeTitleProblem(title);
  if (problem !== null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `title contains ${problem} wording` });
  }
});

const PinnedRefSchema = z.object({
  id: z.string().min(1).max(80).regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
  version: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/)
    .refine((version) => version.toLowerCase() !== "unknown", "version must be pinned"),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
}).strict();

const PinnedRefsSchema = z.array(PinnedRefSchema).min(1).max(32)
  .refine((refs) => new Set(refs.map((ref) => ref.id)).size === refs.length, "ref ids must be unique");

const AcceptanceIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const AcceptanceSchema = z.object({
  rule: z.literal("all-pass"),
  clauses: z.array(AcceptanceIdSchema).min(1).max(256)
    .refine((ids) => new Set(ids).size === ids.length, "clause ids must be unique"),
  negativeControls: z.array(AcceptanceIdSchema).min(1).max(64)
    .refine((ids) => new Set(ids).size === ids.length, "negative control ids must be unique"),
}).strict().superRefine((acceptance, ctx) => {
  if (acceptance.negativeControls.some((id) => acceptance.clauses.includes(id))) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["negativeControls"],
      message: "clauses and negative controls must be disjoint",
    });
  }
});

const FundingSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unfunded") }).strict(),
  z.object({ status: z.literal("funded"), opportunityId: z.string().min(1).max(200) }).strict(),
]);

export const ChallengeDescriptorSchema: z.ZodType<ChallengeDescriptor, z.ZodTypeDef, unknown> = z.object({
  schema: z.literal(CHALLENGE_DESCRIPTOR_SCHEMA),
  id: z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
  title: TitleSchema,
  track: z.enum(CHALLENGE_TRACKS),
  variant: z.enum(CHALLENGE_VARIANTS),
  specs: PinnedRefsSchema,
  fixtures: PinnedRefsSchema,
  runner: PinnedRefSchema,
  environment: z.object({ device: z.literal("synthetic"), network: z.literal("none") }).strict(),
  submission: z.object({ form: z.literal("source-archive") }).strict(),
  acceptance: AcceptanceSchema,
  funding: FundingSchema.default({ status: "unfunded" }),
  deadline: z.object({ closesAt: z.string().datetime({ offset: true }) }).strict().optional(),
  evaluation: z.object({ method: z.literal("pinned-runner-result"), reviewer: z.literal("independent") }).strict(),
  disclosure: z.object({ materials: z.literal("public-only"), results: z.literal("unpublished") }).strict(),
}).strict();

export function parseChallengeDescriptor(input: unknown): ChallengeDescriptor {
  return ChallengeDescriptorSchema.parse(input);
}
