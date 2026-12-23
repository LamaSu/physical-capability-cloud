/** Pure revision-bound request sharing. Budgets are labels, never spending authority. */
import { z } from "zod";
import { canonicalize } from "../util/canonical.js";

const IdSchema = z.string().min(1);
const RevisionSchema = z.number().int().safe().min(1);
const TimestampSchema = z.string().datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)), "invalid timestamp");

export const SubmittedRequestSchema = z.object({
  requestId: IdSchema,
  revision: RevisionSchema,
  principal: IdSchema,
  capability: IdSchema,
  serviceAreas: z.array(IdSchema).nonempty(),
  timeWindow: z.object({ start: TimestampSchema, end: TimestampSchema }).strict()
    .refine((window) => Date.parse(window.end) > Date.parse(window.start), "end must follow start"),
  visibility: z.enum(["private", "restricted", "public"]).default("private"),
  expiresAt: TimestampSchema,
  state: z.enum(["open", "withdrawn", "fulfilled"]),
  budget: z.object({
    amountMinor: z.number().int().safe().min(0),
    currency: IdSchema,
    basis: z.enum(["ceiling", "estimate"]),
  }).strict().optional(),
}).strict();
export type SubmittedRequest = z.infer<typeof SubmittedRequestSchema>;

export const VisitSchema = z.object({
  kind: z.literal("visit"), at: TimestampSchema, query: z.string(),
}).strict();
export type Visit = z.infer<typeof VisitSchema>;

export const RequestFieldSchema = SubmittedRequestSchema.keyof();
export type RequestField = z.infer<typeof RequestFieldSchema>;
export const RedactedNoticeSchema = SubmittedRequestSchema.partial().strict();
export type RedactedNotice = z.infer<typeof RedactedNoticeSchema>;

export const InvitationGrantSchema = z.object({
  grantId: IdSchema,
  requestId: IdSchema,
  requestRevision: RevisionSchema,
  recipients: z.array(IdSchema).optional(),
  eligibleClass: IdSchema.optional(),
  allowedFields: z.array(RequestFieldSchema)
    .refine((fields) => new Set(fields).size === fields.length, "duplicate allowed fields"),
  purpose: IdSchema,
  contactMethod: IdSchema,
  expiresAt: TimestampSchema,
  withdrawnAt: TimestampSchema.optional(),
}).strict().refine((grant) => (grant.recipients?.length ?? 0) > 0 || grant.eligibleClass !== undefined,
  "provide recipients or an eligible class");
export type InvitationGrant = z.infer<typeof InvitationGrantSchema>;

export const ReplySchema = z.object({
  grantId: IdSchema,
  requestId: IdSchema,
  requestRevision: RevisionSchema,
  responder: IdSchema,
  body: z.string().min(1),
  at: TimestampSchema,
}).strict();
export type Reply = z.infer<typeof ReplySchema>;

/** Only literal true authorizes class access; false, unknown and errors deny it. */
export type EligibilityCheck = (recipient: string, eligibleClass: string) => unknown;
export interface RecipientContext {
  recipient: string;
  isEligible?: EligibilityCheck;
}
export interface ReadRequestContext extends RecipientContext {
  request: z.input<typeof SubmittedRequestSchema>;
  grant: InvitationGrant;
  now: string;
}
export interface RequestAccess {
  recipient: string;
  grantId: string;
  fields: RequestField[];
  at: string;
}
export type ReadRequestDenial = {
  allowed: false;
  reason: "request-not-open" | "request-expired" | "revision-mismatch"
    | "grant-withdrawn" | "grant-expired" | "not-eligible";
};
export type ReadRequestResult = {
  allowed: true;
  fields: RedactedNotice;
  access: RequestAccess;
} | ReadRequestDenial;

/** Validate detached plain data, without running input getters or toJSON. Invalid records throw. */
function parseData<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  return schema.parse(JSON.parse(canonicalize(value)));
}

export function canReadRequest(input: ReadRequestContext): ReadRequestResult {
  const request = parseData(SubmittedRequestSchema, input.request);
  const grant = parseData(InvitationGrantSchema, input.grant);
  const recipient = IdSchema.parse(input.recipient);
  const now = TimestampSchema.parse(input.now);
  const at = Date.parse(now);
  if (request.state !== "open") return { allowed: false, reason: "request-not-open" };
  if (at >= Date.parse(request.expiresAt)) return { allowed: false, reason: "request-expired" };
  if (grant.requestId !== request.requestId || grant.requestRevision !== request.revision) {
    return { allowed: false, reason: "revision-mismatch" };
  }
  if (grant.withdrawnAt !== undefined && Date.parse(grant.withdrawnAt) <= at) {
    return { allowed: false, reason: "grant-withdrawn" };
  }
  if (at >= Date.parse(grant.expiresAt)) return { allowed: false, reason: "grant-expired" };
  let eligible = false;
  if (grant.eligibleClass !== undefined && input.isEligible !== undefined) {
    try {
      eligible = input.isEligible(recipient, grant.eligibleClass) === true;
    } catch {
      eligible = false;
    }
  }
  if (!grant.recipients?.includes(recipient) && !eligible) {
    return { allowed: false, reason: "not-eligible" };
  }
  const fields: RedactedNotice = Object.fromEntries(grant.allowedFields
    .filter((field) => request[field] !== undefined)
    .map((field) => [field, request[field]]));
  return {
    allowed: true,
    fields,
    access: { recipient, grantId: grant.grantId, fields: Object.keys(fields) as RequestField[], at: now },
  };
}

/** Recipient context is required for disclosure; a grant alone cannot identify the reader. */
export function redactedNotice(
  request: z.input<typeof SubmittedRequestSchema>,
  grant: InvitationGrant,
  now: string,
  context?: RecipientContext,
): RedactedNotice | undefined {
  if (context === undefined) return undefined;
  const result = canReadRequest({
    request, grant, now, recipient: context.recipient, isEligible: context.isEligible,
  });
  return result.allowed ? result.fields : undefined;
}

export interface ReplyContext {
  request: z.input<typeof SubmittedRequestSchema>;
  grant: InvitationGrant;
  isEligible?: EligibilityCheck;
}
export type AcceptReplyResult = { accepted: true; reply: Reply; access: RequestAccess } | {
  accepted: false;
  reason: ReadRequestDenial["reason"] | "grant-mismatch";
};

export function acceptReply(reply: Reply, context: ReplyContext): AcceptReplyResult {
  const parsed = parseData(ReplySchema, reply);
  const request = parseData(SubmittedRequestSchema, context.request);
  const grant = parseData(InvitationGrantSchema, context.grant);
  if (parsed.requestId !== request.requestId || parsed.requestRevision !== request.revision) {
    return { accepted: false, reason: "revision-mismatch" };
  }
  if (parsed.grantId !== grant.grantId) return { accepted: false, reason: "grant-mismatch" };
  const result = canReadRequest({
    request, grant, recipient: parsed.responder, isEligible: context.isEligible, now: parsed.at,
  });
  return result.allowed
    ? { accepted: true, reply: parsed, access: result.access }
    : { accepted: false, reason: result.reason };
}

export function openDemandSummary(
  requests: readonly (z.input<typeof SubmittedRequestSchema> | Visit)[],
  invitations: readonly InvitationGrant[],
  now: string,
): { asOf: string; openRequests: number; invitations: number } {
  const asOf = TimestampSchema.parse(now);
  const records = parseData(z.array(z.union([SubmittedRequestSchema, VisitSchema])), requests);
  const grants = parseData(z.array(InvitationGrantSchema), invitations);
  const latest = new Map<string, SubmittedRequest>();
  for (const record of records) {
    if ("kind" in record) continue;
    const previous = latest.get(record.requestId);
    if (previous === undefined || record.revision >= previous.revision) latest.set(record.requestId, record);
  }
  return {
    asOf,
    openRequests: [...latest.values()].filter((request) =>
      request.state === "open" && Date.parse(asOf) < Date.parse(request.expiresAt)).length,
    // Invitations are a separate count of supplied grants, including historical grants.
    invitations: grants.length,
  };
}

/** No introduction is implied by a visit or by merely submitting a request. */
export function introductionsFor(record: SubmittedRequest | Visit): [] {
  parseData(z.union([SubmittedRequestSchema, VisitSchema]), record);
  return [];
}
